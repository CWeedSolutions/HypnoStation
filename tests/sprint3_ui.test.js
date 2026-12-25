/**
 * sprint3_ui.test.js
 * Automated verification for Sprint 3:
 *   - Local offline Vue 3.5.25 bundle & tightened CSP in index.html
 *   - CSS @layer cascade architecture, extracted coyote.css / jukebox.css, semantic --z-* scale
 *     (verifying .subliminal-flash-layer < .settings-modal-backdrop < persistent E-Stop)
 *   - OLED Midnight (#000000) theme in themes.css & ThemeSettingsModal
 *   - video-player.css theme CSS variable tokenization
 *   - Base :focus-visible & @media (prefers-reduced-motion: reduce)
 *   - Vue component fixes: ThemeSettingsModal Escape key, TagAutocompleteBox blur timer cleanup,
 *     AppToolbar semantic <button> navigation, zero direct prop mutations in PlaylistContextMenu & MetaPlaylistEditor
 *   - FloatingStageControls 5-control Live HUD, collapsible Engineering drawer, isolated window chrome,
 *     persistent E-Stop, ultra-dim ambient telemetry dot, and '?' HotkeySheetModal
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import {
    HYPNOSTATION_THEMES,
    ThemeSettingsModal,
    TagAutocompleteBox,
    AppToolbar,
    PlaylistContextMenu,
    MetaPlaylistEditor,
    FloatingStageControls,
    HotkeySheetModal,
    STAGE_HOTKEY_GROUPS
} from '../src/components/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        console.log(`  PASS  ${name}`);
        passed++;
    } catch (err) {
        console.error(`  FAIL  ${name}`);
        console.error(`        ${err && err.stack ? err.stack : err}`);
        failed++;
    }
}

console.log('\n=== Sprint 3: Modern UI, CSS Layers, Offline Vue & Live Control Surface Tests ===\n');

await test('Offline Vue 3 bundle exists locally and index.html removes unpkg CDN & tightens CSP', () => {
    const vuePath = path.join(ROOT, 'src/vendor/vue.global.prod.js');
    assert.strictEqual(fs.existsSync(vuePath), true, 'src/vendor/vue.global.prod.js must exist');
    const stat = fs.statSync(vuePath);
    assert.ok(stat.size > 100000, `Local Vue bundle looks truncated (${stat.size} bytes)`);

    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.strictEqual(html.includes('unpkg.com'), false, 'index.html must not depend on unpkg.com CDN');
    assert.match(html, /<script\s+src="src\/vendor\/vue\.global\.prod\.js"><\/script>/);
    const scriptSrcMatch = html.match(/script-src\s+([^;]+);/);
    assert.ok(scriptSrcMatch, 'CSP must define a script-src directive');
    const scriptTokens = scriptSrcMatch[1].trim().split(/\s+/);
    const allowedTokens = new Set(["'self'", "'unsafe-eval'", 'blob:', 'hypno-src:']);
    assert.ok(scriptTokens.includes("'self'"), "CSP script-src must include 'self'");
    assert.ok(scriptTokens.includes("'unsafe-eval'"), "CSP script-src must include 'unsafe-eval' for Vue template compiler");
    for (const tok of scriptTokens) {
        assert.ok(allowedTokens.has(tok), `Unexpected token in CSP script-src: ${tok}`);
    }
    for (const forbidden of ['http:', 'https:', '*', "'unsafe-inline'", 'data:']) {
        assert.strictEqual(scriptTokens.includes(forbidden), false, `CSP script-src must forbid ${forbidden}`);
    }
});

await test('CSS cascade uses @layer, extracts coyote.css & jukebox.css, and defines semantic --z-* hierarchy', () => {
    const appCss = fs.readFileSync(path.join(ROOT, 'src/styles/app.css'), 'utf8');
    const baseCss = fs.readFileSync(path.join(ROOT, 'src/styles/base.css'), 'utf8');
    const themesCss = fs.readFileSync(path.join(ROOT, 'src/styles/themes.css'), 'utf8');
    const toolbarCss = fs.readFileSync(path.join(ROOT, 'src/styles/toolbar.css'), 'utf8');

    assert.match(appCss, /@layer\s+base,\s*themes,\s*layout,\s*components,\s*overrides;/);
    assert.match(appCss, /@import\s+url\('\.\/base\.css'\)\s+layer\(base\);/);
    assert.match(appCss, /@import\s+url\('\.\/coyote\.css'\)\s+layer\(components\);/);
    assert.match(appCss, /@import\s+url\('\.\/jukebox\.css'\)\s+layer\(components\);/);

    assert.strictEqual(fs.existsSync(path.join(ROOT, 'src/styles/coyote.css')), true);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'src/styles/jukebox.css')), true);

    // Semantic z-index scale in base.css
    const zSubliminal = Number((baseCss.match(/--z-subliminal:\s*(\d+)/) || [])[1]);
    const zHud = Number((baseCss.match(/--z-hud:\s*(\d+)/) || [])[1]);
    const zModal = Number((baseCss.match(/--z-modal-backdrop:\s*(\d+)/) || [])[1]);
    const zEstop = Number((baseCss.match(/--z-estop:\s*(\d+)/) || [])[1]);

    assert.ok(zSubliminal > 0 && zHud > zSubliminal, '--z-hud must sit above --z-subliminal');
    assert.ok(zModal > zSubliminal, '--z-modal-backdrop must sit strictly above --z-subliminal');
    assert.ok(zEstop > zModal, '--z-estop must sit strictly above modals');

    assert.match(appCss, /\.subliminal-flash-layer[\s\S]*?z-index:\s*var\(--z-subliminal/);
    assert.match(themesCss, /\.settings-modal-backdrop[\s\S]*?z-index:\s*var\(--z-modal-backdrop/);
    assert.match(toolbarCss, /\.floating-persistent-estop-btn[\s\S]*?z-index:\s*var\(--z-estop/);
    assert.match(baseCss, /:focus-visible/, 'base.css must define keyboard :focus-visible outline');
    assert.match(baseCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, 'base.css must honor prefers-reduced-motion');
});

await test('OLED Midnight pure-black (#000000) theme is registered in themes.css and ThemeSettingsModal', () => {
    const themesCss = fs.readFileSync(path.join(ROOT, 'src/styles/themes.css'), 'utf8');
    assert.match(themesCss, /\[data-theme="oled_midnight"\][\s\S]*?--bg-primary:\s*#000000;/);
    const oled = HYPNOSTATION_THEMES.find(t => t.key === 'oled_midnight');
    assert.ok(oled, 'HYPNOSTATION_THEMES must include oled_midnight');
    const defaultTheme = HYPNOSTATION_THEMES.find(t => t.key === 'hypnostation');
    assert.ok(defaultTheme, 'HYPNOSTATION_THEMES must include default hypnostation theme');
    assert.strictEqual(oled.swatches[0], '#000000');
});

await test('video-player.css uses theme CSS variables instead of hardcoded palette hexes', () => {
    const vpCss = fs.readFileSync(path.join(ROOT, 'src/styles/video-player.css'), 'utf8');
    const barePaletteHex = vpCss
        .split(/\r?\n/)
        .filter(l => /#[0-9a-fA-F]{3,6}\b/.test(l) && !/var\(/.test(l) && !/#000000/.test(l));
    assert.ok(barePaletteHex.length <= 5, `Expected <=5 status-only hex lines, found ${barePaletteHex.length}: ${barePaletteHex.join(' | ')}`);
    assert.match(vpCss, /var\(--panel-bg/);
    assert.match(vpCss, /var\(--accent-gradient/);
    assert.match(vpCss, /var\(--text-primary/);
});

await test('ThemeSettingsModal closes on Escape key and removes listener in beforeUnmount', () => {
    const listeners = new Map();
    const prevWin = global.window;
    try {
        global.window = {
            addEventListener: (ev, fn) => listeners.set(ev, fn),
            removeEventListener: (ev, fn) => { if (listeners.get(ev) === fn) listeners.delete(ev); }
        };
        let closedCount = 0;
        const ctx = {
            visible: true,
            $emit: (ev) => { if (ev === 'close') closedCount++; }
        };
        ThemeSettingsModal.mounted.call(ctx);
        assert.strictEqual(typeof listeners.get('keydown'), 'function');

        let prevented = false;
        listeners.get('keydown')({ key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() {}, stopImmediatePropagation() {} });
        assert.strictEqual(closedCount, 1);
        assert.strictEqual(prevented, true);

        // When hidden, Escape must not emit close
        ctx.visible = false;
        listeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
        assert.strictEqual(closedCount, 1);

        ThemeSettingsModal.beforeUnmount.call(ctx);
        assert.strictEqual(listeners.has('keydown'), false, 'beforeUnmount must remove keydown listener');
    } finally {
        global.window = prevWin;
    }
});

await test('TagAutocompleteBox tracks and clears its blur timer in beforeUnmount', async () => {
    const ctx = {
        ...TagAutocompleteBox.data(),
        suggestions: ['ambient'],
        suggestionsOpen: true
    };
    TagAutocompleteBox.methods.onBlur.call(ctx);
    assert.ok(ctx._blurTimer !== null, 'onBlur must track _blurTimer');

    TagAutocompleteBox.beforeUnmount.call(ctx);
    assert.strictEqual(ctx._blurTimer, null, 'beforeUnmount must clear _blurTimer');

    await new Promise(r => setTimeout(r, 230));
    assert.strictEqual(ctx.suggestionsOpen, true, 'Cancelled blur timer must not fire after unmount');
});

await test('AppToolbar uses semantic <button type="button"> controls instead of clickable divs/imgs', () => {
    const tpl = AppToolbar.template;
    assert.strictEqual(/<div[^>]*class="toolbar-fav-btn"/.test(tpl), false, 'Nav icons must not be clickable <div> elements');
    assert.strictEqual(/<img[^>]*@click/.test(tpl), false, 'Home icon must not attach @click directly to <img>');
    const buttonMatches = tpl.match(/<button[\s\S]*?type="button"/g) || [];
    assert.ok(buttonMatches.length >= 9, `Expected >=9 semantic buttons in AppToolbar, found ${buttonMatches.length}`);
});

await test('PlaylistContextMenu & MetaPlaylistEditor emit events without mutating props directly', () => {
    // 1. PlaylistContextMenu template & methods must not mutate menu.showCreateInput or menu.newPlaylistName
    assert.strictEqual(PlaylistContextMenu.template.includes('v-model="menu.'), false, 'PlaylistContextMenu must not v-model mutate menu prop');
    assert.strictEqual(PlaylistContextMenu.template.includes('menu.showCreateInput ='), false, 'PlaylistContextMenu must not assign to menu.showCreateInput');

    const frozenMenu = Object.freeze({ visible: true, targetFile: 'files/clips/a.mp4', showCreateInput: false, newPlaylistName: '' });
    const emitted = [];
    const pcmCtx = {
        ...PlaylistContextMenu.data(),
        menu: frozenMenu,
        isBatchSelection: false,
        batchFilesList: [],
        $emit: (...args) => emitted.push(args)
    };
    pcmCtx.showCreateInput = true;
    pcmCtx.newPlaylistName = '  Evening Flow  ';
    PlaylistContextMenu.methods.onCreateAndAdd.call(pcmCtx);
    assert.deepStrictEqual(emitted, [['create-and-add', 'files/clips/a.mp4', 'Evening Flow']]);
    assert.strictEqual(pcmCtx.showCreateInput, false);
    assert.strictEqual(pcmCtx.newPlaylistName, '');

    // 2. MetaPlaylistEditor must not use v-model on item.playMode / item.loopCount
    assert.strictEqual(MetaPlaylistEditor.template.includes('v-model="item.'), false, 'MetaPlaylistEditor must not v-model mutate playlist item prop');
    assert.strictEqual(MetaPlaylistEditor.template.includes('v-model.number="item.'), false, 'MetaPlaylistEditor must not v-model.number mutate playlist item prop');

    const metaEmits = [];
    const mpeCtx = { $emit: (...args) => metaEmits.push(args) };
    MetaPlaylistEditor.methods.onUpdateChildMode.call(mpeCtx, 1, 'loop');
    MetaPlaylistEditor.methods.onUpdateChildLoopCount.call(mpeCtx, 1, '5');
    assert.deepStrictEqual(metaEmits, [
        ['update-child', { index: 1, playMode: 'loop' }],
        ['update-child', { index: 1, loopCount: 5 }]
    ]);
});

await test('FloatingStageControls separates Live HUD, Engineering drawer, corner window chrome, persistent E-Stop, ambient dot, and ? hotkey sheet', () => {
    const tpl = FloatingStageControls.template;
    assert.match(tpl, /live-hud-arm-btn/, 'Live HUD must include Arm control');
    assert.match(tpl, /live-hud-power-group/, 'Live HUD must include Master Power + Lock control');
    assert.match(tpl, /live-hud-arc-group/, 'Live HUD must include Stage Arc Transport control');
    assert.match(tpl, /live-hud-feel-pill/, 'Live HUD must include Feel pill');
    assert.match(tpl, /live-hud-edge-btn[\s\S]*?<kbd class="floating-kbd">E<\/kbd>/, 'Live HUD must include Edge button with E keycap');
    assert.match(tpl, /floating-engineering-drawer/, 'Must provide collapsible Engineering drawer');
    assert.match(tpl, /floating-window-chrome-corner/, 'Window chrome must be isolated in top-right corner');
    assert.match(tpl, /floating-persistent-estop-btn/, 'Persistent E-Stop must remain outside auto-hiding containers');
    assert.match(tpl, /floating-ambient-telemetry-dot/, 'Must include ultra-dim corner ambient telemetry pulse dot');
    assert.match(tpl, /<hotkey-sheet-modal/, 'Must embed ? HotkeySheetModal');

    // Test '?' hotkey toggles hotkeySheetVisible and ignores text inputs
    const listeners = new Map();
    const prevWin = global.window;
    try {
        global.window = {
            addEventListener: (ev, fn) => listeners.set(ev, fn),
            removeEventListener: (ev, fn) => { if (listeners.get(ev) === fn) listeners.delete(ev); }
        };
        const ctx = { ...FloatingStageControls.data() };
        FloatingStageControls.mounted.call(ctx);

        // Typing '?' inside an INPUT must NOT open sheet
        listeners.get('keydown')({ key: '?', target: { tagName: 'INPUT' }, preventDefault() {} });
        assert.strictEqual(ctx.hotkeySheetVisible, false);

        // Pressing '?' on the stage opens sheet
        listeners.get('keydown')({ key: '?', target: { tagName: 'BODY' }, preventDefault() {} });
        assert.strictEqual(ctx.hotkeySheetVisible, true);

        // Pressing '?' again closes sheet
        listeners.get('keydown')({ key: '?', target: { tagName: 'BODY' }, preventDefault() {} });
        assert.strictEqual(ctx.hotkeySheetVisible, false);

        FloatingStageControls.beforeUnmount.call(ctx);
        assert.strictEqual(listeners.has('keydown'), false);
    } finally {
        global.window = prevWin;
    }

    assert.ok(Array.isArray(STAGE_HOTKEY_GROUPS) && STAGE_HOTKEY_GROUPS.length >= 2);
    assert.strictEqual(HotkeySheetModal.name, 'HotkeySheetModal');
});

await test('FloatingStageControls includes Home/Exit button in window chrome corner and non-overlapping CSS offsets', () => {
    const tpl = FloatingStageControls.template;
    const chromeIdx = tpl.indexOf('floating-window-chrome-corner');
    assert.ok(chromeIdx > 0, 'floating-window-chrome-corner must exist');
    const chromeSlice = tpl.slice(chromeIdx, tpl.indexOf('<!-- Persistent Hardware E-Stop'));
    assert.match(chromeSlice, /win-btn-exit[\s\S]*?\$emit\('exit'\)/, 'Window chrome corner must include a Home/Exit button that emits exit');
    assert.match(chromeSlice, /floating-chrome-divider/, 'Window chrome corner must visually separate Home from window buttons');

    const liveHudSlice = tpl.slice(tpl.indexOf('isLivePerformanceMode'), tpl.indexOf('<!-- B. Standard Media Stage Mode'));
    assert.match(liveHudSlice, /win-btn-global-menu[\s\S]*?\$emit\('toggle-settings'\)/, 'Live HUD pill must provide direct Global Settings & Effects button in layout editor');

    const toolbarCss = fs.readFileSync(path.join(ROOT, 'src/styles/toolbar.css'), 'utf8');
    assert.match(toolbarCss, /--stage-chrome-width:\s*162px;/, 'toolbar.css must define non-overlapping --stage-chrome-width');
    assert.match(toolbarCss, /\.floating-persistent-estop-btn[\s\S]*?right:\s*calc\(var\(--stage-edge/, 'Persistent E-Stop must offset cleanly past window chrome width');
    assert.match(toolbarCss, /\.unified-floating-stage-controls\.has-persistent-estop[\s\S]*?var\(--stage-estop-width/, 'Floating HUD pill must offset cleanly past both window chrome and persistent E-Stop');
});

await test('Estim controller eliminates duplicate embedded scrollbars and provides 4-tab DAW synthesizer workspace', async () => {
    const coyoteCss = fs.readFileSync(path.join(ROOT, 'src/styles/coyote.css'), 'utf8');
    assert.match(coyoteCss, /\.coyote-pulse-panel\s+\.coyote-panel-body[\s\S]*?overflow:\s*hidden\s*!important;/, 'Outer embedded panel body must not create a second scrollbar');
    assert.match(coyoteCss, /\.coyote-embedded-scroll[\s\S]*?overflow:\s*hidden;/, 'Embedded wrapper scroll host must defer scrolling to the single .daw-tab-viewport');
    assert.match(coyoteCss, /\.daw-tab-viewport[\s\S]*?overflow-y:\s*auto;/, 'Single .daw-tab-viewport must own vertical scrolling');
    assert.match(coyoteCss, /\.daw-rack-grid[\s\S]*?grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/, 'DAW rack grid must use a symmetrical 2-column layout');

    const { coyote_controller } = await import('../src/modules/coyote_controller.js');
    const data = coyote_controller.data();
    assert.strictEqual(data.active_studio_tab, 'perform', 'Default studio tab should be perform');
    assert.strictEqual(typeof coyote_controller.methods.setStudioTab, 'function');

    const tpl = coyote_controller.template;
    for (const tab of ['perform', 'synth', 'mod', 'hardware']) {
        assert.ok(tpl.includes(`setStudioTab('${tab}')`), `DAW tab bar must include '${tab}' tab`);
    }
    assert.match(tpl, /daw-master-bar/, 'Must render pinned DAW master bar');
    assert.match(tpl, /daw-live-meter-strip/, 'Must render persistent live output meter strip');
    assert.match(tpl, /daw-tab-bar/, 'Must render DAW module tab bar');
    assert.match(tpl, /daw-tab-viewport/, 'Must render single scrollable DAW tab viewport');

    // Verify both templates compile cleanly with the bundled Vue 3 compiler
    const vm = await import('vm');
    const vueSrc = fs.readFileSync(path.join(ROOT, 'src/vendor/vue.global.prod.js'), 'utf8');
    const decodeEnt = (s) => String(s)
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
    const mockEl = () => ({
        _html: '',
        set innerHTML(v) { this._html = String(v); },
        get innerHTML() { return this._html; },
        get textContent() { return decodeEnt(this._html); },
        get children() {
            const m = this._html.match(/^<div foo="([\s\S]*)">$/);
            const attrVal = m ? decodeEnt(m[1]) : decodeEnt(this._html);
            return [{ getAttribute: () => attrVal }];
        },
        childNodes: []
    });
    const sandbox = {
        window: {},
        self: {},
        document: { createElement: mockEl, createElementNS: mockEl },
        console
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(vueSrc, sandbox);
    assert.strictEqual(typeof sandbox.Vue.compile, 'function', 'Bundled Vue must expose compile()');

    let compileErrors = [];
    const fnFsc = sandbox.Vue.compile(FloatingStageControls.template, { onError: (e) => compileErrors.push(`FloatingStageControls: ${e.message}`) });
    const fnCtrl = sandbox.Vue.compile(coyote_controller.template, { onError: (e) => compileErrors.push(`coyote_controller: ${e.message}`) });
    assert.strictEqual(typeof fnFsc, 'function', 'FloatingStageControls template must compile to a render function');
    assert.strictEqual(typeof fnCtrl, 'function', 'coyote_controller template must compile to a render function');
    assert.deepStrictEqual(compileErrors, [], `Vue template compilation errors: ${compileErrors.join('; ')}`);
});

console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
if (failed > 0) {
    process.exit(1);
}
