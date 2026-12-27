// GMerry no Cinnamon 6.8: cópia adaptada de ../extension.js e ../btree.js do
// commit 1f7a65bbb8dab52b5b54d8f7be119257cc37c9bc. Para listar o que falta portar:
//   git log 1f7a65bbb8dab52b5b54d8f7be119257cc37c9bc.. -- extension.js btree.js
// Spec: docs/designs/gmerry-cinnamon.md.

imports.cairo; // sem ele o GJS não converte o que get_image devolve
const Clutter = imports.gi.Clutter;
const Gdk = imports.gi.Gdk;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const Signals = imports.signals;
const St = imports.gi.St;
const cairo = imports.gi.cairo;
const Main = imports.ui.main;
const Settings = imports.ui.settings;

const GAP = 12; // px
const BORDER = 3; // px, em volta da janela em foco, por fora dela (cabe no GAP); 0 desliga
const BORDER_FALLBACK = '#35a854'; // só se o tema não informar a cor de destaque
const CORNER = 32; // px: tamanho do canto fotografado para medir o arredondamento
const CORNER_DELAY = 300; // ms depois da última mudança de tamanho, com a animação já no fim
const ANIMATION_DURATION = 250; // ms
const SLIDE_DURATION = 350; // ms, ao passar para outro monitor
const OPEN_DURATION = 150; // ms, vezes a velocidade escolhida em Efeitos
const OPEN_WAIT = 250; // ms: espera máxima até a janela nova ocupar a vaga; depois aparece onde estiver
const FIT_DELAY = 200; // ms até conferir quem não aceitou o tamanho da vaga
const TILE_ON_STARTUP = true;
const TOGGLE_KEY = '<Super>t';
const ANIMATE_SCALE = true; // false: só desliza a posição (plano B da spec)
const SETTLE_DELAY = 500; // ms
const STARTUP_WAITS = 20; // esperas de SETTLE_DELAY por Main.RunState.RUNNING antes de repartir assim mesmo
const BOUNCE_MAX = 6; // trocas de monitor da mesma janela...
const BOUNCE_WINDOW = 2e6; // ...neste intervalo (µs) antes de a trava agir
const SWAP = {'push-tile-left': -1, 'push-tile-right': 1};
const SIDES = ['top', 'bottom', 'left', 'right'];

// Layout BTree portado do Krohnkite: https://github.com/anametologin/krohnkite
// (commit eba5558), de src/layouts/btreelayout.ts (create_parts e
// build_binary_tree), HalfSplitLayoutPart.apply em src/layouts/layoutpart.ts e
// LayoutUtils.splitWeighted em src/layouts/layoututils.ts.
//
// SPDX-FileCopyrightText: 2018 Eon S. Jeon <esjeon@hyunmu.am>
// SPDX-FileCopyrightText: 2024 Vjatcheslav V. Kolchkov <akl334@protonmail.ch>
// SPDX-License-Identifier: MIT
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
//
// O porte é mais curto que o original porque aqui a proporção é sempre meio a
// meio e não há redimensionamento.

// Retângulos {x, y, width, height} de `count` janelas em `area`, na ordem delas.
function btreeRects(count, area, gap) {
    if (count === 0)
        return [];
    let primary = 1;
    if (count > 2) {
        // A constante em vez de Math.log2 é a do original, que mira ES5.
        const level = Math.ceil(Math.log(count) * 1.442695);
        const cap = 2 ** (level - 1);
        const half = 2 ** (level - 2);
        primary = count > cap + half ? count - cap : half;
    }
    return split(area, count, primary, true, gap);
}

// O original limita a profundidade da árvore ao nível da raiz, mas como cada nó
// entrega a metade (piso) à primária, o limite nunca é atingido.
function split(rect, count, primary, horizontal, gap) {
    if (count === 1)
        return [rect];
    const [pos, len] = horizontal ? ['x', 'width'] : ['y', 'height'];
    const first = Math.floor((rect[len] - gap) / 2);
    // splitWeighted dá à segunda parte o pixel que sobra quando o espaço é ímpar.
    const a = {...rect, [len]: first};
    const b = {...rect, [pos]: rect[pos] + first + gap, [len]: rect[len] - first - gap};
    const rest = count - primary;
    return split(a, primary, Math.floor(primary / 2), !horizontal, gap)
        .concat(split(b, rest, Math.floor(rest / 2), !horizontal, gap));
}

// Em que lado do monitor um retângulo reserva espaço: as mesmas regras de
// Chrome.updateRegions, para somar o gap ao que já está reservado.
function strutSide(m, x1, y1, x2, y2) {
    const [mx2, my2] = [m.x + m.width, m.y + m.height];
    if (x1 <= m.x && x2 >= mx2)
        return y1 <= m.y ? 'top' : y2 >= my2 ? 'bottom' : null;
    if (y1 <= m.y && y2 >= my2)
        return x1 <= m.x ? 'left' : x2 >= mx2 ? 'right' : null;
    return x1 <= m.x ? 'left' : y1 <= m.y ? 'top' : x2 >= mx2 ? 'right' : y2 >= my2 ? 'bottom' : null;
}

// Inclui a meia maximização das metades nativas (só na vertical).
const maximized = win => win.maximized_horizontally || win.maximized_vertically;
// Em todas as áreas sem escolha do usuário: pedido pelo app, ou monitor não
// primário com workspaces-only-on-primary (o Muffin a põe em todas as áreas).
const allAreas = win => win.is_always_on_all_workspaces() ||
    (Meta.prefs_get_workspaces_only_on_primary() && !win.is_on_primary_monitor());
const same = (a, b) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
// O Cinnamon não tem o display.list_all_windows() do GNOME Shell. Esta lista inclui a janela que ainda anima o fechamento.
const allWindows = () => global.get_window_actors().map(actor => actor.meta_window);

const interfaceSettings = new Gio.Settings({schema_id: 'org.cinnamon.desktop.interface'});

// A cor de destaque escolhida em Temas não tem chave própria no Cinnamon: ela
// vem dentro do tema. A parte cheia do controle deslizante é sempre dessa cor.
function accentColor() {
    const probe = new St.Widget({style_class: 'slider popup-slider-menu-item', visible: false});
    Main.uiGroup.add_child(probe); // o tema só vale para ator no palco
    const [found, color] = probe.get_theme_node().lookup_color('-slider-active-background-color', false);
    probe.destroy();
    const hex = found ? color.to_string().slice(0, 7) : null; // #rrggbbaa sem o alfa
    // O tema "cinnamon" não segue a cor escolhida (o controle é branco): vale a do tema dos aplicativos.
    const neutral = !found || (color.red === color.green && color.green === color.blue);
    return (neutral && appThemeAccent()) || hex || BORDER_FALLBACK;
}

// A mesma cor, lida do arquivo de tema do Cinnamon que acompanha o tema dos aplicativos.
function appThemeAccent() {
    const name = interfaceSettings.get_string('gtk-theme');
    const dirs = [`${GLib.get_home_dir()}/.themes`,
        ...[GLib.get_user_data_dir(), ...GLib.get_system_data_dirs()].map(dir => `${dir}/themes`)];
    for (const dir of dirs) {
        try {
            const [, bytes] = GLib.file_get_contents(`${dir}/${name}/cinnamon/cinnamon.css`);
            const match = /-slider-active-background-color:\s*(#[0-9a-f]{6})\b/i.exec(new TextDecoder().decode(bytes));
            if (match)
                return match[1];
        } catch { /* o tema não está nesta pasta */ }
    }
    return null;
}

// Raio do canto superior esquerdo de uma imagem quadrada, pela transparência:
// acha onde a janela começa em cada linha e escolhe o círculo que melhor combina.
// `at(x, y)` devolve o alfa.
function fitRadius(at, size) {
    const solid = at(size - 1, size - 1) / 2; // a sombra é bem mais fraca que isso
    const rows = Math.min(8, size);
    const edges = [];
    for (let y = 0; y < rows; y++) {
        let x = 0;
        while (x < size && at(x, y) < solid)
            x++;
        edges.push(x);
    }
    let best = 0, least = Infinity;
    for (let radius = 0; radius <= size; radius += 0.5) {
        let error = 0;
        for (let y = 0; y < rows; y++) {
            const up = radius - y - 0.5;
            const x = up > 0 ? radius - Math.sqrt(radius * radius - up * up) : 0;
            error += (x - edges[y]) ** 2;
        }
        if (error < least)
            [best, least] = [radius, error];
    }
    return best;
}

// Quem arredonda a janela é o próprio programa, cada um de um jeito, e nada
// informa o raio: só medindo. Na ordem do CSS: cima-esq., cima-dir., baixo-dir., baixo-esq.
function cornerRadii(win) {
    const actor = win.get_compositor_private();
    const f = win.get_frame_rect();
    const b = win.get_buffer_rect();
    const n = Math.min(CORNER, f.width, f.height);
    return [[0, 0], [1, 0], [1, 1], [0, 1]].map(([right, bottom]) => {
        const surface = actor.get_image(new cairo.RectangleInt({
            x: f.x - b.x + right * (f.width - n),
            y: f.y - b.y + bottom * (f.height - n),
            width: n,
            height: n,
        }));
        const size = Math.min(surface.getWidth(), surface.getHeight());
        const image = Gdk.pixbuf_get_from_surface(surface, 0, 0, size, size);
        if (!image.get_has_alpha())
            return 0;
        const [pixels, stride] = [image.get_pixels(), image.get_rowstride()];
        const flip = (v, on) => on ? size - 1 - v : v;
        const radius = fitRadius((x, y) => pixels[flip(y, bottom) * stride + flip(x, right) * 4 + 3], size);
        return radius * n / size; // a imagem sai nos pixels do app, que com escala são mais
    });
}

// Canal combinado com a extensão Rounded Corners, que recorta as janelas por
// cima do que o programa desenhou (a imagem medida não mostra isso) e deixa em
// win._roundedCornersRadius o raio [cima, baixo]. Quem carrega primeiro o cria.
function roundedCorners() {
    let notifier = global.roundedCornersNotifier;
    if (typeof notifier?.connect !== 'function') {
        notifier = {enabled: false};
        Signals.addSignalMethods(notifier);
        global.roundedCornersNotifier = notifier;
    }
    return notifier;
}

// Todo tratador passa por aqui: uma exceção vai para o log e deixa as janelas
// onde estão.
function guard(fn) {
    try {
        fn();
    } catch (e) {
        global.logError(`gmerry: ${e}`, e);
    }
}

class GMerry {
    constructor(meta) {
        this._path = meta.path;
        this._uuid = meta.uuid;
        this._floating = []; // regras {app, title}, em minúsculas
    }

    enable() {
        // Membros privados do Cinnamon: uma versão futura pode mudá-los.
        const chrome = Main.layoutManager._chrome;
        if (typeof chrome?.updateRegions !== 'function' || typeof chrome._queueUpdateRegions !== 'function' ||
            !Array.isArray(chrome._trackedActors)) {
            global.logError('gmerry: Main.layoutManager._chrome sem updateRegions, _queueUpdateRegions ou _trackedActors; nada montado');
            return;
        }
        this._chrome = chrome;
        this._strips = []; // por monitor: {top, bottom, left, right}

        // As faixas são reposicionadas logo antes de o Cinnamon recalcular os
        // struts, o que ele faz a cada mudança do painel ou dos monitores.
        const original = chrome.updateRegions;
        const sync = () => this._syncStrips();
        this._active = true;
        const self = this;
        chrome.updateRegions = function (...args) {
            // Um erro nas faixas não pode impedir o cálculo do próprio Cinnamon.
            if (self._active)
                guard(sync);
            return original.apply(this, args);
        };
        // Direto, não _queueUpdateRegions: numa recarga pode haver um recálculo já
        // agendado, preso ao envoltório do disable() anterior, e a fila não agenda outro.
        chrome.updateRegions();

        this._settings = new Settings.ExtensionSettings(this, this._uuid);
        this._settings.connect('changed::floating', () => guard(() => {
            this._readFloating();
            this._schedule();
        }));
        this._readFloating();

        // Estado só em memória, por número de criação da janela (inteiro), para
        // não prender a janela fechada.
        this._order = new Map(); // seq -> número de ordem (troca de lugar)
        this._drawn = new Set(); // seq das janelas que já desenharam
        this._requested = new Map(); // seq -> último retângulo pedido
        this._pending = new Map(); // seq -> onde aparecia antes do pedido (null: não animar)
        this._fresh = new Set(); // seq das janelas que o Cinnamon está animando
        this._animated = new Set(); // atores com animação nossa em curso
        this._monocle = new Set(); // chaves dos grupos em Monocle; sobrevive ao Super+T
        this._bounces = new Map(); // seq -> {since, n}: trocas de monitor recentes
        this._last = new Map(); // seq -> retângulo onde a janela foi posta por último
        this._joining = new Set(); // seq das já maximizadas ao ligar o tiling: entram na divisão
        this._jumped = new Map(); // seq -> de onde a janela veio ao trocar de monitor
        this._grabbed = null;
        this._border = null; // borda da janela em foco, filha do ator dela
        this._seen = new Map(); // seq -> {monitor, frame, before}: moldura no monitor atual e no anterior
        this._radii = new Map(); // seq -> arredondamento medido de cada canto
        this._measure = 0;
        this._covered = new Map(); // ator escondido atrás da janela da frente no Monocle -> {opacity, id}
        this._fades = new WeakSet(); // animações de opacidade do Cinnamon já acompanhadas
        this._opening = new Map(); // seq -> {actor, id}: abertas agora, escondidas até ocupar a vaga
        this._accent = null; // cor de destaque do tema, lida quando preciso
        this._later = 0;
        this._settle = 0;
        this._fit = 0;
        this._refits = new Map(); // seq -> pedidos refeitos desde a última divisão
        this._waits = 0;
        this._on = false;

        const icon = name => Gio.FileIcon.new(Gio.File.new_for_path(`${this._path}/icons/${name}.svg`));
        this._tiledIcon = icon('gmerry-symbolic');
        this._monocleIcon = icon('gmerry-monocle-symbolic');
        this._offIcon = icon('gmerry-off-symbolic'); // só no aviso: no painel quem apaga é a opacidade
        // Membro privado do Cinnamon; panels tem buracos (null) nos índices sem painel.
        // shortcut: painel criado depois do enable fica sem ícone; ouvir panelManager se incomodar
        // Um ícone por monitor: com barra em cima e embaixo, só na de cima.
        const {PanelLoc} = imports.ui.panel;
        const panels = Main.panelManager.panels.filter(Boolean);
        const hasTop = panel => panels.some(other => other.monitorIndex === panel.monitorIndex && other.panelPosition === PanelLoc.top);
        this._buttons = panels.filter(panel => panel.panelPosition === PanelLoc.top || !hasTop(panel)).map(panel => {
            const button = new St.Button({
                style_class: 'applet-box',
                reactive: true,
                track_hover: true,
                child: new St.Icon({
                    gicon: this._tiledIcon,
                    style_class: 'system-status-icon',
                    icon_size: panel.getPanelZoneIconSize('right', St.IconType.SYMBOLIC),
                    opacity: 128,
                }),
            });
            button.connect('clicked', () => guard(() => this._toggle()));
            panel._rightBox.insert_child_at_index(button, 0); // primeiro da área direita
            return button;
        });
        // Fora de _setTiling: o ícone acompanha a janela maximizada também com o tiling desligado.
        this._iconSignals = [
            [roundedCorners(), roundedCorners().connect('radius-changed', (_notifier, win) => guard(() => {
                if (this._border && win === global.display.focus_window)
                    this._styleBorder(win);
            }))],
            // Tema ou cor de destaque trocados: refaz a borda na cor nova.
            [Main.themeManager, Main.themeManager.connect('theme-set', () => guard(() => this._resetAccent()))],
            [interfaceSettings, interfaceSettings.connect('changed::gtk-theme', () => guard(() => this._resetAccent()))],
            [global.display, global.display.connect('notify::focus-window', () => guard(() => {
                // Histórico curto do foco: _follow precisa saber quem tinha o foco ao ser movida.
                this._prevFocus = this._focus;
                this._focus = global.display.focus_window;
                this._focusAt = GLib.get_monotonic_time();
                this._syncIcon();
            }))],
            // Maximizar e restaurar passam por aqui; a troca de foco não avisa.
            [global.window_manager, global.window_manager.connect('size-changed', () => guard(() => this._syncIcon(true)))],
        ];
        this._watcher = {}; // dono dos sinais de _watchScale: vale também com o tiling desligado
        global.display.connectObject('window-created', (_display, win) =>
            guard(() => this._watchScale(win.get_compositor_private())), this._watcher);
        for (const win of allWindows())
            this._watchScale(win.get_compositor_private());
        this._focus = global.display.focus_window;
        this._prevFocus = null;
        this._focusAt = 0;
        this._full = this._announce = false;
        this._syncIcon();

        if (!Main.keybindingManager.addHotKey('gmerry-toggle', TOGGLE_KEY, () => guard(() => this._toggle())))
            global.logError(`gmerry: atalho ${TOGGLE_KEY} ocupado; tiling sem atalho`);
        if (TILE_ON_STARTUP)
            this._setTiling(true);
    }

    disable() {
        Main.keybindingManager.removeHotKey('gmerry-toggle');
        if (!this._chrome)
            return;
        this._setTiling(false);
        this._settings.finalize();
        this._settings = null;
        for (const [source, id] of this._iconSignals)
            source.disconnect(id);
        global.display.disconnectObject(this._watcher);
        for (const win of allWindows())
            this._unwatchScale(win.get_compositor_private());
        this._watcher = null;
        for (const button of this._buttons)
            button.destroy();
        this._buttons = this._tiledIcon = this._monocleIcon = this._offIcon = this._focus = this._prevFocus = null;
        this._order = this._drawn = this._requested = this._pending = this._fresh = this._animated = this._monocle = this._bounces = this._last = this._joining = this._jumped = this._radii = this._opening = this._seen = null;
        // Um updateRegions já agendado ainda aponta para o envoltório: sem a
        // marca, ele não recria as faixas destruídas abaixo.
        this._active = false;
        delete this._chrome.updateRegions;
        this._destroyStrips(); // removeChrome já pede o recálculo dos struts
        this._chrome = null;
    }

    _destroyStrips() {
        for (const strips of this._strips) {
            for (const actor of Object.values(strips)) {
                Main.layoutManager.removeChrome(actor);
                actor.destroy();
            }
        }
        this._strips = [];
    }

    _syncStrips() {
        const lm = Main.layoutManager;
        const monitors = lm.monitors;
        if (this._strips.length !== monitors.length) {
            this._destroyStrips();
            this._strips = monitors.map(() => Object.fromEntries(SIDES.map(side => {
                const actor = new Clutter.Actor({reactive: false});
                lm.addChrome(actor, {affectsStruts: true, affectsInputRegion: false});
                return [side, actor];
            })));
        }
        const mine = new Set(this._strips.flatMap(strips => Object.values(strips)));

        // Quanto os outros (painéis) já reservam em cada lado de cada monitor.
        const insets = monitors.map(() => ({top: 0, bottom: 0, left: 0, right: 0}));
        for (const {actor, affectsStruts} of this._chrome._trackedActors) {
            if (!affectsStruts || mine.has(actor))
                continue;
            const m = lm.findMonitorForActor(actor);
            if (!m)
                continue;
            const [x, y] = actor.get_transformed_position().map(Math.round);
            const [w, h] = actor.get_transformed_size().map(Math.round);
            const side = strutSide(m, x, y, x + w, y + h);
            if (!side)
                continue;
            const size = {top: y + h - m.y, bottom: m.y + m.height - y, left: x + w - m.x, right: m.x + m.width - x}[side];
            insets[m.index][side] = Math.max(insets[m.index][side], size);
        }

        monitors.forEach((m, i) => {
            const t = Object.fromEntries(SIDES.map(side => [side, insets[i][side] + GAP]));
            const set = (side, x, y, w, h) => {
                this._strips[i][side].set_position(x, y);
                this._strips[i][side].set_size(w, h);
            };
            set('top', m.x, m.y, m.width, t.top);
            set('bottom', m.x, m.y + m.height - t.bottom, m.width, t.bottom);
            set('left', m.x, m.y, t.left, m.height);
            set('right', m.x + m.width - t.right, m.y, t.right, m.height);
        });
    }

    // Vela inteira: a janela em foco ocupa a área toda (maximizada de verdade ou,
    // com o tiling ligado, Monocle do grupo). Sem botões (disable), nada.
    _syncIcon(announce = false) {
        if (!this._buttons)
            return;
        announce ||= this._announce;
        this._announce = false;
        const win = global.display.focus_window;
        // _key só em janela elegível: a de fora pode não ter área de trabalho.
        const full = win && (maximized(win) || (this._on && this._eligible(win) && this._monocle.has(this._key(win))));
        for (const button of this._buttons) {
            button.child.gicon = full ? this._monocleIcon : this._tiledIcon;
            button.child.opacity = this._on ? 255 : 128;
        }
        if (announce && this._on && !!full !== this._full)
            Main.osdWindowManager.show(-1, full ? this._monocleIcon : this._tiledIcon, full ? 'Monocle' : 'Tiling');
        this._full = !!full;
        this._syncBorder();
    }

    // Filha do ator da janela: acompanha sozinha a animação, a pilha e a troca
    // de área de trabalho. Só nas janelas que o tiling controla.
    _resetAccent() {
        this._accent = null;
        this._border?.destroy();
        this._syncBorder();
    }

    _syncBorder() {
        const win = global.display.focus_window;
        const actor = BORDER && this._on && win && this._eligible(win) && !maximized(win)
            ? win.get_compositor_private() : null;
        if (this._border && this._border.get_parent() !== actor)
            this._border.destroy(); // o 'destroy' abaixo zera a referência
        if (!actor) {
            this._cancelMeasure();
            return;
        }
        const f = win.get_frame_rect();
        const b = win.get_buffer_rect();
        const w = BORDER * global.ui_scale; // o St também multiplica os px do estilo
        const [width, height] = [f.width + 2 * w, f.height + 2 * w];
        const created = !this._border;
        if (created) {
            const border = new St.Widget({reactive: false});
            // Também quando a janela fecha e leva a borda junto.
            border.connect('destroy', () => {
                if (this._border === border)
                    this._border = null;
            });
            actor.add_child(border);
            this._border = border;
            if (!this._radii.has(win.get_stable_sequence()) && !this._fading(actor) && !this._animated.has(actor))
                this._measureCorners(win);
            this._styleBorder(win);
        }
        // O app pode mudar os cantos junto com o tamanho: mede de novo quando assentar.
        if (created || this._border.width !== width || this._border.height !== height) {
            this._scheduleMeasure(win);
        }
        this._border.set_position(f.x - b.x - w, f.y - b.y - w);
        this._border.set_size(width, height);
    }

    // Abrir e restaurar: o Cinnamon guarda a opacidade do ator, parte de zero e
    // volta a ela. Mexer no meio a deixaria errada; confere de novo no fim.
    _fading(actor) {
        const fade = actor.get_transition('opacity');
        if (fade && !this._fades.has(fade)) {
            this._fades.add(fade);
            fade.connect('stopped', () => {
                if (this._on)
                    this._schedule();
            });
        }
        const seq = actor.meta_window.get_stable_sequence();
        return !!fade || this._fresh.has(seq) || this._opening.has(seq);
    }

    // No Monocle as janelas ficam empilhadas no mesmo lugar, e os cantos e as
    // sombras das de trás vazam pelos cantos arredondados da que está na frente.
    // Só esconde a que está de fato coberta e parada. Pela opacidade: as
    // miniaturas (Alt+Tab, barra, Expo) desenham a janela sem depender dela.
    // Efeito de desenho (cantos e sombra do Rounded Corners) guarda a janela numa
    // imagem, 2x num monitor de 125% e 1x num de 100%. Ao trocar de escala, o
    // Clutter mostra a imagem velha com a escala nova, no dobro ou na metade do
    // tamanho, até o app redesenhar algo. Pede o redesenho na hora.
    _watchScale(actor) {
        if (!actor)
            return;
        actor.connectObject(
            'resource-scale-changed', () => {
                if (actor.has_effects())
                    actor.queue_redraw();
            },
            'actor-added', (_actor, child) => guard(() => this._watchScale(child)),
            this._watcher);
        for (const child of actor.get_children())
            this._watchScale(child);
    }

    _unwatchScale(actor) {
        if (!actor)
            return;
        actor.disconnectObject(this._watcher);
        for (const child of actor.get_children())
            this._unwatchScale(child);
    }

    _syncCovered() {
        const covered = new Set();
        if (this._on && this._monocle.size) {
            const tops = new Map(); // grupo -> moldura da janela da frente
            for (const actor of global.get_window_actors().reverse()) { // da frente para trás
                const win = actor.meta_window;
                if (!this._eligible(win) || win === this._grabbed || maximized(win))
                    continue;
                const key = this._key(win);
                if (!this._monocle.has(key) || this._animated.has(actor))
                    continue;
                const f = win.get_frame_rect();
                const top = tops.get(key);
                if (!top) {
                    this._uncover(actor);
                    // Ainda aparecendo: não esconde nada, a de baixo é que se vê.
                    if (this._fading(actor))
                        continue;
                    tops.set(key, f);
                    // Efeito do Cinnamon que começou com ela ainda escondida e voltou a zero.
                    if (actor.opacity === 0)
                        actor.opacity = 255;
                }
                else if (f.x >= top.x && f.y >= top.y && f.x + f.width <= top.x + top.width &&
                    f.y + f.height <= top.y + top.height && !this._fading(actor))
                    covered.add(actor);
            }
        }
        for (const actor of [...this._covered.keys()]) {
            if (!covered.has(actor))
                this._uncover(actor);
        }
        for (const actor of covered) {
            if (this._covered.has(actor))
                continue;
            const opacity = actor.opacity || 255; // o usuário pode ter ajustado a dele
            actor.opacity = 0;
            // Um efeito do Cinnamon mexeu nela: solta e confere de novo, com ele no fim.
            const id = actor.connect('notify::opacity', () => guard(() => {
                this._forget(actor);
                this._schedule();
            }));
            this._covered.set(actor, {opacity, id});
        }
    }

    _forget(actor) {
        const state = this._covered.get(actor);
        if (state)
            actor.disconnect(state.id);
        this._covered.delete(actor);
        return state;
    }

    _uncover(actor) {
        const state = this._forget(actor);
        if (state)
            actor.opacity = state.opacity;
    }

    _scheduleMeasure(win) {
        this._cancelMeasure();
        this._measure = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CORNER_DELAY, () => {
            this._measure = 0;
            guard(() => {
                const actor = win.get_compositor_private();
                if (!actor || this._border?.get_parent() !== actor)
                    return;
                if (this._fading(actor) || this._animated.has(actor)) { // transparente ou deslizando, a medida sairia errada
                    this._scheduleMeasure(win);
                    return;
                }
                this._measureCorners(win);
                this._styleBorder(win);
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelMeasure() {
        if (this._measure)
            GLib.source_remove(this._measure);
        this._measure = 0;
    }

    _measureCorners(win) {
        this._border.hide(); // não sair na foto
        guard(() => this._radii.set(win.get_stable_sequence(), cornerRadii(win)));
        this._border.show();
    }

    _styleBorder(win) {
        const [top, bottom] = win._roundedCornersRadius ?? [];
        const clipped = [top, top, bottom, bottom];
        const radii = (this._radii.get(win.get_stable_sequence()) ?? [0, 0, 0, 0]).map((own, i) =>
            Math.max(own, (clipped[i] ?? 0) * global.ui_scale)); // a curva maior é a que aparece
        // O lado de dentro da borda acompanha a janela; o de fora é a mesma curva,
        // mais larga. Canto reto na janela, canto reto na borda.
        const css = radii.map(radius => radius ? `${Math.round(radius / global.ui_scale) + BORDER}px` : '0').join(' ');
        // Com escala quebrada (125%) a borda e a janela arredondam para pixels
        // diferentes e sobra uma fresta: avança 1 px por cima da janela.
        const overlap = Number.isInteger(global.display.get_monitor_scale(win.get_monitor())) ? 0 : 1;
        this._border.set_style(`border: ${BORDER + overlap}px solid ${this._accent ??= accentColor()}; border-radius: ${css};`);
    }

    // A janela em foco mandada a outra área de trabalho leva o usuário junto.
    _follow(win) {
        const recent = win === this._prevFocus && GLib.get_monotonic_time() - this._focusAt < 500000;
        const workspace = win.get_workspace();
        if ((win === this._focus || recent) && workspace && workspace !== global.workspace_manager.get_active_workspace() &&
            !Main.expo.visible && !Main.overview.visible) { // lá o usuário arrasta janelas entre áreas sem sair
            // Como o Cinnamon faz ao levar a janela: ela fica parada enquanto as áreas deslizam.
            Main.wm._movingWindow = win;
            workspace.activate_with_focus(win, global.get_current_time());
        }
    }

    _toggle() {
        this._setTiling(!this._on);
        // O desenho do aviso é o do estado novo. Não serve o _full: a janela
        // maximizada ao ligar conta nele, mas vai entrar na divisão.
        const win = global.display.focus_window;
        const monocle = this._on && win && this._eligible(win) && this._monocle.has(this._key(win));
        const icon = !this._on ? this._offIcon : monocle ? this._monocleIcon : this._tiledIcon;
        Main.osdWindowManager.show(-1, icon, this._on ? 'Tiling ligado' : 'Tiling desligado');
    }

    _setTiling(on) {
        if (on === this._on)
            return;
        this._on = on;
        this._syncIcon();
        const schedule = () => this._schedule();
        // Retomada e hotplug mudam monitores e área útil em rajada; repartir no
        // meio pede janelas altas demais, que o Muffin empurra para o monitor
        // vizinho. Reparte uma vez só, SETTLE_DELAY depois do último evento.
        // shortcut: espera fixa; se um painel demorar mais, esperar a área útil assentar
        const settle = () => {
            if (this._later)
                Meta.later_remove(this._later);
            if (this._settle)
                GLib.source_remove(this._settle);
            this._later = 0;
            this._unpinAll();
            this._jumped.clear(); // na rajada a origem pode ser de um monitor que sumiu
            this._settle = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_DELAY, () => {
                this._settle = 0;
                schedule();
                return GLib.SOURCE_REMOVE;
            });
        };
        if (on) {
            for (const [name, step] of Object.entries(SWAP))
                Meta.keybindings_set_custom_handler(name, (_display, win) => guard(() => this._swap(win, step)));
            Meta.keybindings_set_custom_handler('toggle-maximized', (_display, win) => guard(() => this._toggleMonocle(win)));
            global.display.connectObject(
                'window-created', (_display, win) => guard(() => this._track(win, false)),
                // No Muffin o sinal traz o display antes da janela, e sai também em modal sem janela (Alt+Tab).
                'restacked', () => guard(() => this._syncCovered()),
                'grab-op-begin', (_display, ...args) => {
                    this._grabbed = args.find(arg => arg instanceof Meta.Window) ?? null;
                    if (this._grabbed)
                        this._pending.delete(this._grabbed.get_stable_sequence());
                },
                // Sozinho (janela levada a outro monitor) reparte na hora; na rajada, _schedule espera o settle.
                'window-entered-monitor', (_display, _monitor, win) => {
                    if (win === this._grabbed || this._bounced(win))
                        return;
                    // O Muffin teleporta a janela para o outro monitor: a animação parte de onde ela estava.
                    const seq = win.get_stable_sequence();
                    if (this._last.has(seq)) {
                        this._jumped.set(seq, this._last.get(seq));
                        guard(() => this._pin(win));
                    } else {
                        guard(() => this._slideFloating(win));
                    }
                    schedule();
                },
                'grab-op-end', (_display, ...args) => {
                    const win = this._grabbed;
                    this._grabbed = null;
                    if (win && args.includes(Meta.GrabOp.MOVING))
                        guard(() => this._drop(win));
                    schedule();
                },
                'workareas-changed', settle, this);
            Main.layoutManager.connectObject('monitors-changed', settle, this);
            // As janelas que já existem contam como desenhadas; a ordem das que
            // fecharam com o tiling desligado é descartada.
            const alive = new Set();
            for (const win of allWindows()) {
                this._track(win, true);
                if (win.maximized_horizontally && win.maximized_vertically)
                    this._joining.add(win.get_stable_sequence());
                alive.add(win.get_stable_sequence());
            }
            this._syncIcon(); // de novo: _eligible só vale depois do _track
            for (const seq of this._order.keys()) {
                if (!alive.has(seq))
                    this._order.delete(seq);
            }
            schedule();
            return;
        }
        for (const name of [...Object.keys(SWAP), 'toggle-maximized'])
            Meta.keybindings_set_custom_handler(name, null); // devolve ao Muffin
        if (this._later)
            Meta.later_remove(this._later);
        if (this._settle)
            GLib.source_remove(this._settle);
        if (this._fit)
            GLib.source_remove(this._fit);
        this._later = this._settle = this._fit = this._waits = 0;
        global.display.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        for (const win of allWindows()) {
            win.disconnectObject(this);
            win.get_compositor_private()?.disconnectObject(this);
        }
        // Nenhuma janela pode ficar desenhada num lugar e recebendo cliques em outro.
        for (const actor of this._animated) {
            actor.remove_all_transitions();
            actor.set_scale(1, 1);
            actor.set_translation(0, 0, 0);
        }
        this._animated.clear();
        for (const seq of [...this._opening.keys()])
            this._release(seq);
        this._syncCovered(); // desligado: mostra todas
        this._drawn.clear();
        this._requested.clear();
        this._pending.clear();
        this._fresh.clear();
        this._bounces.clear();
        this._last.clear();
        this._joining.clear();
        this._jumped.clear();
        this._grabbed = null;
    }

    // Trava de pingue-pongue: um app maior que a vaga é empurrado pelo Muffin
    // para o monitor vizinho, o que reparte e pode empurrá-lo de volta, sem fim.
    // Passado o limite, a troca de monitor dele deixa de repartir.
    _bounced(win) {
        const seq = win.get_stable_sequence();
        const now = GLib.get_monotonic_time();
        const b = this._bounces.get(seq);
        if (b && now - b.since < BOUNCE_WINDOW)
            return ++b.n > BOUNCE_MAX;
        this._bounces.set(seq, {since: now, n: 1});
        return false;
    }

    _track(win, drawn) {
        const seq = win.get_stable_sequence();
        const schedule = () => this._schedule();
        // Restaurada, desmaximizada ou fora da tela cheia: o Cinnamon anima essa
        // janela, então o próximo retângulo dela vai sem animação nossa.
        const fresh = restored => {
            if (restored)
                this._fresh.add(seq);
            schedule();
        };
        win.connectObject(
            'unmanaging', () => guard(() => this._untrack(win)),
            'size-changed', () => guard(() => this._moved(win)),
            'position-changed', () => guard(() => this._moved(win)),
            'workspace-changed', () => { guard(() => this._follow(win)); schedule(); },
            'notify::minimized', () => fresh(!win.minimized),
            'notify::fullscreen', () => fresh(!win.is_fullscreen()),
            'notify::maximized-horizontally', () => fresh(!win.maximized_horizontally),
            'notify::maximized-vertically', () => fresh(!win.maximized_vertically),
            this);
        if (drawn) {
            this._drawn.add(seq);
            return;
        }
        // Nunca pedir tamanho a uma janela que ainda não desenhou.
        const actor = win.get_compositor_private();
        actor.connectObject('first-frame', () => {
            actor.disconnectObject(this);
            // Aberta maximizada: entra na divisão. A maximizada depois pelo
            // usuário não passa por aqui.
            if (maximized(win))
                win.unmaximize(Meta.MaximizeFlags.BOTH);
            this._drawn.add(seq);
            this._fresh.add(seq); // sem animação de movimento nossa na abertura
            this._hold(win, actor);
            schedule();
        }, this);
    }

    // O efeito de abertura do Cinnamon prende a janela onde ela nasceu, e ela só
    // pula para a vaga quando ele acaba. Então encerra o dele, esconde a janela
    // até ela chegar à vaga e faz ali o mesmo efeito (crescer e aparecer).
    _hold(win, actor) {
        const wm = Main.wm;
        if (!wm.desktop_effects_windows || wm.desktop_effects_map_type === 'none' || !this._eligible(win))
            return;
        const seq = win.get_stable_sequence();
        actor.remove_all_transitions(); // o Cinnamon dá o efeito dele por concluído
        actor.opacity = 0;
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, OPEN_WAIT, () => {
            this._opening.get(seq).id = 0;
            guard(() => this._reveal(seq));
            return GLib.SOURCE_REMOVE;
        });
        this._opening.set(seq, {actor, id});
    }

    // Tira da espera e deixa a janela visível, sem efeito.
    _release(seq) {
        const state = this._opening.get(seq);
        if (!state)
            return null;
        this._opening.delete(seq);
        if (state.id)
            GLib.source_remove(state.id);
        state.actor.opacity = 255;
        return state.actor;
    }

    _reveal(seq) {
        const actor = this._release(seq);
        if (!actor)
            return;
        actor.set_pivot_point(0.5, 0.5);
        actor.set_scale(0.94, 0.94);
        actor.opacity = 0;
        actor.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: OPEN_DURATION * (Main.wm.window_effect_multiplier ?? 1),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            // Também se outra animação a interromper.
            onStopped: () => {
                actor.remove_all_transitions();
                actor.set_scale(1, 1);
                actor.set_pivot_point(0, 0);
                actor.opacity = 255;
            },
        });
    }

    _untrack(win) {
        const seq = win.get_stable_sequence();
        const actor = win.get_compositor_private();
        this._release(seq);
        win.disconnectObject(this);
        actor?.disconnectObject(this);
        this._animated.delete(actor);
        this._uncover(actor);
        for (const state of [this._order, this._drawn, this._requested, this._pending, this._fresh, this._bounces, this._last, this._joining, this._jumped, this._radii, this._seen])
            state.delete(seq);
        if (this._grabbed === win)
            this._grabbed = null;
        this._schedule();
    }

    _schedule() {
        if (!this._on || this._later || this._settle)
            return;
        // Antes de o Cinnamon terminar de subir, a área útil ainda muda: espera,
        // mas não para sempre.
        if (Main.runState !== Main.RunState.RUNNING && this._waits < STARTUP_WAITS) {
            this._waits++;
            this._settle = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_DELAY, () => {
                this._settle = 0;
                this._schedule();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._waits = 0;
        this._later = Meta.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._later = 0; // depois de um erro, só o próximo evento tenta de novo
            guard(() => this._relayout());
            return false;
        });
    }

    _eligible(win) {
        return win.get_window_type() === Meta.WindowType.NORMAL &&
            !win.get_transient_for() &&
            // Launcher: sem layer-shell no Muffin chega como janela normal; fica solta.
            win.get_wm_class() !== 'vicinae' &&
            !this._floats(win) &&
            // allows_resize() é falso em toda janela maximizada, que fica no grupo.
            (win.allows_resize() || maximized(win)) &&
            !win.is_skip_taskbar() &&
            !win.minimized &&
            !win.is_fullscreen() &&
            (allAreas(win) || win.get_workspace()) &&
            // Fixada pelo usuário em todas as áreas: fica solta.
            (allAreas(win) || !win.is_on_all_workspaces()) &&
            this._drawn.has(win.get_stable_sequence());
    }

    _readFloating() {
        const text = value => String(value ?? '').trim().toLowerCase();
        this._floating = (this._settings.getValue('floating') ?? [])
            .filter(rule => rule.enabled)
            .map(rule => ({app: text(rule.app), title: text(rule.title)}))
            .filter(rule => rule.app || rule.title); // linha vazia valeria para todas
    }

    // Janela da lista de exceções: abre onde o Muffin a põe e fica fora da divisão.
    _floats(win) {
        const names = [win.get_wm_class(), win.get_wm_class_instance(), win.get_gtk_application_id()]
            .map(name => name?.toLowerCase());
        const title = (win.get_title() ?? '').toLowerCase();
        return this._floating.some(rule =>
            (!rule.app || names.includes(rule.app)) && title.includes(rule.title));
    }

    _rank(win) {
        const seq = win.get_stable_sequence();
        return this._order.get(seq) ?? seq;
    }

    // Grupos por (área de trabalho, monitor), cada um em ordem; a chave vem da
    // própria janela, então trocar de monitor não deixa estado velho.
    _groups() {
        const groups = new Map();
        for (const win of allWindows()) {
            if (!this._eligible(win))
                continue;
            const key = this._key(win);
            if (!groups.has(key))
                groups.set(key, []);
            groups.get(key).push(win);
        }
        for (const wins of groups.values())
            wins.sort((a, b) => this._rank(a) - this._rank(b));
        return groups;
    }

    _key(win) {
        const ws = allAreas(win) ? 'all' : win.get_workspace().index();
        return `${ws}:${win.get_monitor()}`;
    }

    // Maximizada de verdade cobriria o grupo e deixaria a vaga dela vazia por
    // trás. Com o tiling ligado, maximizar (botão, clique duplo no título) é o
    // mesmo que Meta+F: alterna o Monocle do grupo. A que já estava maximizada ao
    // ligar o tiling só entra na divisão. Devolve as que saíram do maximizado.
    _absorbMaximized() {
        const freed = new Set();
        const keys = new Set();
        for (const win of allWindows()) {
            if (win === this._grabbed || !win.maximized_horizontally || !win.maximized_vertically || !this._eligible(win))
                continue;
            if (!this._joining.delete(win.get_stable_sequence()))
                keys.add(this._key(win));
            freed.add(win);
        }
        for (const win of freed)
            win.unmaximize(Meta.MaximizeFlags.BOTH);
        for (const key of keys) {
            if (!this._monocle.delete(key))
                this._monocle.add(key);
            this._announce = true;
        }
        return freed;
    }

    _relayout() {
        const freed = this._absorbMaximized();
        // Todos os retângulos antes do primeiro pedido: um erro aqui não deixa
        // a divisão pela metade.
        const plan = [];
        for (const [key, wins] of this._groups()) {
            const a = wins[0].get_work_area_current_monitor();
            const area = {x: a.x, y: a.y, width: a.width, height: a.height};
            const rects = this._monocle.has(key) ? wins.map(() => area) : btreeRects(wins.length, area, GAP);
            rects.forEach((rect, i) => plan.push([wins[i], rect]));
        }
        for (const [win, rect] of plan)
            this._place(win, rect, freed.has(win));
        this._refits.clear();
        this._scheduleFit();
        this._unpinAll(); // as que não receberam vaga
        this._jumped.clear();
        this._fresh.clear();
        this._syncIcon();
        this._syncCovered();
    }

    // `force`: acabou de sair do maximizado; a moldura ainda é a antiga e o app
    // vai voltar ao tamanho de antes, então o pedido sai mesmo que ela coincida.
    _place(win, rect, force) {
        const seq = win.get_stable_sequence();
        const frame = win.get_frame_rect();
        const last = this._requested.get(seq);
        const jumped = this._jumped.get(seq);
        this._jumped.delete(seq);
        this._last.set(seq, rect);
        // Maximizada guarda o lugar por baixo; um app que recusou o tamanho não
        // recebe o mesmo pedido de novo enquanto continuar onde foi posto.
        // Com outro pedido ainda em curso, a moldura atual não basta: o pedido velho
        // chegaria depois e, maior que a área útil, o Muffin empurra a janela de monitor.
        if (maximized(win) || win === this._grabbed || (!force &&
            ((same(frame, rect) && (!last || same(last, rect))) ||
            (last && same(last, rect) && frame.x === (last.at?.x ?? rect.x) && frame.y === (last.at?.y ?? rect.y))))) {
            if (jumped && !maximized(win) && win !== this._grabbed)
                this._glide(win, {...jumped, slide: true}); // monitores iguais: chegou já na vaga
            else if (jumped)
                this._unpin(win);
            if (same(frame, rect))
                this._reveal(seq); // abriu já do tamanho da vaga
            return;
        }
        this._requested.set(seq, {...rect});
        // Já no lugar (só cobre um pedido velho em curso): nada a animar.
        const from = this._fresh.has(seq) || (same(frame, rect) && !force) ? null : jumped ?? this._visual(win);
        this._pending.set(seq, from && {...from, slide: !!jumped});
        if (jumped && !from)
            this._unpin(win);
        win.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
    }

    _scheduleFit() {
        if (this._fit)
            GLib.source_remove(this._fit);
        this._fit = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FIT_DELAY, () => {
            this._fit = 0;
            guard(() => this._fitRefused());
            return GLib.SOURCE_REMOVE;
        });
    }

    // Um app com tamanho mínimo maior que a vaga não responde ao pedido, e o
    // Muffin deixa a janela onde estava, por cima das outras. Leva para a vaga no
    // tamanho que ela tem, sem sair da área útil. Um app só lento cairia no mesmo
    // caso, então depois pede o tamanho da vaga mais uma vez.
    _fitRefused() {
        let again = false;
        for (const win of allWindows()) {
            const seq = win.get_stable_sequence();
            const rect = this._last.get(seq);
            if (!rect || win === this._grabbed || maximized(win) || !this._eligible(win))
                continue;
            const f = win.get_frame_rect();
            if (same(f, rect))
                continue;
            // Pedido já dado por atendido, e o app mudou depois: a maximizada
            // sozinha no monitor já tem o tamanho da vaga antes de voltar ao dela.
            if (!this._requested.has(seq)) {
                const n = (this._refits.get(seq) ?? 0) + 1;
                this._refits.set(seq, n);
                if (n > 3)
                    continue; // app que insiste: não brigar
                this._requested.set(seq, {...rect});
            }
            const last = this._requested.get(seq);
            const a = win.get_work_area_current_monitor();
            const x = Math.max(a.x, Math.min(last.x, a.x + a.width - f.width));
            const y = Math.max(a.y, Math.min(last.y, a.y + a.height - f.height));
            last.at = {x, y};
            last.tries = (last.tries ?? 0) + 1;
            if (last.tries > 3)
                continue;
            if (f.x !== x || f.y !== y) {
                win.move_resize_frame(true, x, y, f.width, f.height);
                again = true;
            } else if (!last.retried) {
                last.retried = true;
                win.move_resize_frame(true, x, y, last.width, last.height);
                again = true;
            }
            this._reveal(seq);
        }
        if (again)
            this._scheduleFit();
    }

    // Onde a moldura aparece na tela agora, com a animação em curso. O pivô é
    // o canto do ator (0, 0); a moldura fica em (frame - buffer) dentro dele.
    _visual(win) {
        const actor = win.get_compositor_private();
        const f = win.get_frame_rect();
        const b = win.get_buffer_rect();
        const [sx, sy] = [actor.scale_x, actor.scale_y];
        return {
            x: b.x + actor.translation_x + sx * (f.x - b.x),
            y: b.y + actor.translation_y + sy * (f.y - b.y),
            width: sx * f.width,
            height: sy * f.height,
        };
    }

    // Desenha a janela em `from`, sem mexer no lugar real dela.
    _drawAt(win, from) {
        const actor = win.get_compositor_private();
        const f = win.get_frame_rect();
        const b = win.get_buffer_rect();
        const sx = ANIMATE_SCALE ? from.width / f.width : 1;
        const sy = ANIMATE_SCALE ? from.height / f.height : 1;
        actor.remove_all_transitions();
        actor.set_pivot_point(0, 0);
        actor.set_scale(sx, sy);
        // Com o pivô em (0, 0), a translação compensa o deslocamento da moldura
        // dentro do ator escalado, como se o pivô fosse o canto da moldura.
        actor.set_translation(from.x - b.x - sx * (f.x - b.x), from.y - b.y - sy * (f.y - b.y), 0);
    }

    // Fora da divisão não há vaga: desliza de onde estava no monitor anterior.
    _slideFloating(win) {
        const from = this._seen.get(win.get_stable_sequence())?.before;
        if (from && this._floats(win) && this._drawn.has(win.get_stable_sequence()) &&
            !maximized(win) && !win.minimized && !win.is_fullscreen())
            this._glide(win, {...from, slide: true});
    }

    // Guarda a última moldura em cada monitor. Pela posição: get_monitor() só
    // muda depois deste aviso.
    _see(win) {
        const seq = win.get_stable_sequence();
        const f = win.get_frame_rect();
        const monitor = global.display.get_monitor_index_for_rect(f);
        const frame = {x: f.x, y: f.y, width: f.width, height: f.height};
        const seen = this._seen.get(seq);
        if (seen?.monitor === monitor)
            seen.frame = frame;
        else
            this._seen.set(seq, {monitor, frame, before: seen?.frame});
    }

    // Trocou de monitor: continua desenhada onde estava até a vaga nova ser
    // calculada, senão pisca um quadro no destino antes de deslizar.
    _pin(win) {
        const from = this._jumped.get(win.get_stable_sequence());
        const f = win.get_frame_rect();
        if (!from || !f.width || !f.height || !this._eligible(win) || maximized(win))
            return;
        this._drawAt(win, from);
        this._animated.add(win.get_compositor_private());
    }

    _unpinAll() {
        for (const win of allWindows()) {
            if (this._jumped.has(win.get_stable_sequence()))
                this._unpin(win);
        }
    }

    _unpin(win) {
        const actor = win.get_compositor_private();
        if (!this._animated.delete(actor))
            return;
        actor.remove_all_transitions();
        actor.set_scale(1, 1);
        actor.set_translation(0, 0, 0);
    }

    // A moldura mudou de fato (o app respondeu): a janela parte de onde
    // aparecia antes do pedido. Nunca agenda recálculo.
    _moved(win) {
        this._see(win);
        if (win === global.display.focus_window)
            this._syncBorder();
        const seq = win.get_stable_sequence();
        // Pedido atendido por inteiro: deixa de contar como pedido em curso.
        const last = this._requested.get(seq);
        if (last && same(win.get_frame_rect(), last)) {
            this._requested.delete(seq);
            this._reveal(seq); // só faz algo na que está abrindo
        }
        if (this._last.has(seq) && !same(win.get_frame_rect(), this._last.get(seq)) && !this._later)
            this._scheduleFit();
        if (!this._pending.has(seq)) {
            if (this._jumped.has(seq))
                this._pin(win); // o Muffin a move em mais de um passo
            this._syncCovered();
            return;
        }
        const from = this._pending.get(seq);
        this._pending.delete(seq);
        if (from)
            this._glide(win, from);
        else
            this._syncCovered();
    }

    // Leva a janela, já no lugar real dela, de `from` até lá.
    _glide(win, from) {
        const actor = win.get_compositor_private();
        const duration = from.slide ? SLIDE_DURATION : ANIMATION_DURATION;
        if (!actor || !duration) {
            this._syncCovered();
            return;
        }
        this._drawAt(win, from);
        this._animated.add(actor);
        actor.ease({
            translation_x: 0,
            translation_y: 0,
            scale_x: 1,
            scale_y: 1,
            duration,
            mode: from.slide ? Clutter.AnimationMode.EASE_OUT_CUBIC : Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => {
                this._animated?.delete(actor);
                if (this._on)
                    guard(() => this._syncCovered());
            },
        });
    }

    // Troca a janela em foco com a anterior/próxima da ordem, dando a volta.
    _swap(win, step) {
        if (!win || !this._eligible(win) || maximized(win))
            return;
        const wins = [...this._groups().values()].find(group => group.includes(win));
        const i = wins.indexOf(win);
        const other = wins[(i + step + wins.length) % wins.length];
        if (other === win)
            return;
        this._exchange(win, other);
        this._schedule();
    }

    _exchange(win, other) {
        const [a, b] = [this._rank(win), this._rank(other)];
        this._order.set(win.get_stable_sequence(), b);
        this._order.set(other.get_stable_sequence(), a);
    }

    // Janela solta com o ponteiro sobre a vaga de outra do grupo: trocam de
    // lugar. Fora de qualquer vaga, volta para a dela. Quem chama reparte.
    _drop(win) {
        if (!this._eligible(win) || maximized(win))
            return;
        const key = this._key(win);
        if (this._monocle.has(key))
            return; // todas as vagas são a área inteira
        const [x, y] = global.get_pointer();
        const other = this._groups().get(key).find(w => {
            const r = this._last.get(w.get_stable_sequence());
            return w !== win && r && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
        });
        if (other)
            this._exchange(win, other);
    }

    // Maximizada de verdade só desmaximiza: senão não haveria atalho para
    // tirar do maximizado a janela que abriu assim.
    _toggleMonocle(win) {
        if (!win)
            return;
        if (maximized(win)) {
            win.unmaximize(Meta.MaximizeFlags.BOTH);
            return;
        }
        if (!this._eligible(win))
            return;
        const key = this._key(win);
        if (!this._monocle.delete(key))
            this._monocle.add(key);
        this._announce = true; // o aviso sai no _syncIcon do próximo _relayout
        this._schedule();
    }
}

let gmerry = null;

function init(meta) {
    gmerry = new GMerry(meta);
}

// O launcher não aparece na lista de janelas do painel: ela pergunta ao
// Main.isInteresting, e no Wayland não há como o Vicinae pedir skip-taskbar.
let isInteresting = null;

function enable() {
    isInteresting = Main.isInteresting;
    Main.isInteresting = win => win.get_wm_class() !== 'vicinae' && isInteresting(win);
    gmerry.enable();
}

function disable() {
    gmerry.disable();
    Main.isInteresting = isInteresting;
}
