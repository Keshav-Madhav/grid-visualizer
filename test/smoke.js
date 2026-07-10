// Cross-platform E2E smoke test — drives the real Electron app via Playwright.
//
// Runs locally (real GPU) and in CI on macos-latest / windows-latest (headless =>
// software WebGL via SwiftShader). Asserts CORRECTNESS (launch, WebGL, rasterization,
// physics, all wave modes, no fatal errors). Perf (fps/frame time) is REPORTED but not
// asserted, because CI runners have no GPU — real perf must be measured on real hardware.
//
// Usage: npm run test:e2e
const { _electron: electron } = require('playwright-core');
const path = require('path');
const os = require('os');
const fs = require('fs');

const REPO = path.resolve(__dirname, '..');
const IS_CI = !!process.env.CI;
// Fresh Electron profile each run → deterministic default settings (no stale localStorage).
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-smoke-'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const results = [];
const errors = [];
function check(name, pass, detail) {
    results.push(pass);
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

(async () => {
    // On GPU-less CI runners, force ANGLE→SwiftShader so WebGL still initialises.
    const args = [REPO, `--user-data-dir=${USER_DATA}`];
    if (IS_CI) {
        args.unshift(
            '--enable-unsafe-swiftshader',
            '--use-angle=swiftshader',
            '--ignore-gpu-blocklist',
            '--no-sandbox'
        );
    }

    const app = await electron.launch({ args, cwd: REPO });
    const win = await app.firstWindow();
    win.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    win.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

    await win.waitForLoadState('domcontentloaded');
    check('app launched + window created', true, `title="${await win.title()}"`);
    await sleep(5000); // past the startup splash

    const health = await win.evaluate(() => ({
        platform: (window.electronAPI && window.electronAPI.platform) || 'browser',
        hasGL: typeof gl !== 'undefined' && !!gl,
        glProgram: typeof _glProgram !== 'undefined' && !!_glProgram,
        renderer: (() => { try { const d = gl.getExtension('WEBGL_debug_renderer_info'); return d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); } catch { return 'n/a'; } })(),
        w: glCanvas.width, h: glCanvas.height, dpr: window.devicePixelRatio,
        desync: false, // informational; actual attr not readable back reliably
    }));
    console.log(`    platform=${health.platform}  GPU="${health.renderer}"  canvas=${health.w}x${health.h}@${health.dpr}`);
    check('WebGL context created', health.hasGL);
    check('shader program linked', health.glProgram);
    check('canvas has a backing store', health.w > 0 && health.h > 0);

    // Proof of rasterization: redraw + read back the GL buffer, count lit pixels.
    const raster = await win.evaluate(() => {
        drawDots();
        const w = glCanvas.width, h = glCanvas.height;
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let lit = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] > 10) lit++;
        return { lit, dots: glDotCount };
    });
    check('dots rasterized to GPU', raster.lit > 50, `${raster.lit} lit px, ${raster.dots} dots`);

    const motion = await win.evaluate(() => {
        let moving = 0;
        for (const d of activeDots.values()) if (d.vx * d.vx + d.vy * d.vy > 1) moving++;
        return { moving, active: activeDots.size };
    });
    check('physics live (dots in motion)', motion.moving > 0, `${motion.moving}/${motion.active}`);

    const modes = await win.evaluate(async () => {
        const out = [];
        for (const m of [1, 3, 6, 7, 8, 9]) {
            waveMode = m; waveActive = true; mouseHasEntered = true;
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            drawDots();
            out.push({ m, dots: glDotCount });
        }
        return out;
    });
    check('all wave modes render dots', modes.every(x => x.dots > 0), modes.map(x => `m${x.m}:${x.dots}`).join(' '));

    // Perf — REPORTED ONLY (not asserted; CI is software-rendered).
    await win.evaluate(() => { frameCount = 0; fpsAccum = 0; });
    await sleep(3000);
    const perf = await win.evaluate(() => ({ fps, total: perfTotal, physics: perfPhysics, draw: perfDraw, gc: perfGcHits }));
    console.log(`    PERF (reported, not asserted): fps=${perf.fps} frame=${perf.total.toFixed(2)}ms physics=${perf.physics.toFixed(2)}ms draw=${perf.draw.toFixed(2)}ms gc=${perf.gc}/30${IS_CI ? '  [CI: software WebGL — not representative]' : ''}`);

    const fatal = errors.filter(e => !/Autofill|DevTools|update check failed|net::|ERR_/i.test(e));
    check('no fatal console/page errors', fatal.length === 0, fatal.slice(0, 2).join(' | ') || 'clean');

    await app.close();

    const passed = results.filter(Boolean).length;
    console.log(`\n${passed}/${results.length} checks passed`);
    process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error('SMOKE HARNESS ERROR:', e); process.exit(2); });
