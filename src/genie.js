// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 pdrmottadev
//
// Generated with AI for personal use.
// Do NOT upload to extensions.gnome.org (EGO) unless you understand JavaScript
// and can maintain this code.

// Genie effect: a window being minimized narrows and pours into its dock
// icon, and comes back out the same way.
//
// GNOME Shell binds its minimize handlers when it starts, so they cannot be
// swapped out. Instead, while the extension is enabled, Shell's handlers are
// blocked and these ones run: the genie when it applies, GNOME's own
// animation (Main.wm._minimizeWindow) otherwise.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DURATION = 450;
const OVERLAY_NAME = 'glassDockGenie';
const WINDOW_TYPES = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG];
const DIRECTIONS = {down: 0, left: 1, right: 2};

// The overlay holds a clone of the window and covers both the window and
// the icon. For each pixel the shader finds which point of the window ends
// up there: rows are along the axis towards the icon ("a"), columns across
// it ("c"). Rows nearest the icon narrow first, bending the window into a
// funnel, then every row slides in, the nearest ones leading. Row positions
// grow with the row, so the row of a pixel is found by bisection.
const DECLARATIONS = `
uniform vec2 size;
uniform vec2 winA;
uniform vec2 winC;
uniform vec2 iconA;
uniform vec2 iconC;
uniform float progress;
uniform float dir;

float smooth01(float x) {
    x = clamp(x, 0.0, 1.0);
    return x * x * (3.0 - 2.0 * x);
}

float slideAt(float v) {
    return smooth01((progress - 0.2) / 0.8 * 1.25 - (1.0 - v) * 0.25);
}

float rowAt(float v) {
    return mix(winA.x + v * winA.y, iconA.x + v * iconA.y, slideAt(v));
}

vec2 toFrame(vec2 p) {
    if (dir < 0.5)
        return vec2(p.y, p.x);
    if (dir < 1.5)
        return vec2(size.x - p.x, p.y);
    return p;
}

vec2 fromFrame(vec2 f) {
    if (dir < 0.5)
        return vec2(f.y, f.x);
    if (dir < 1.5)
        return vec2(size.x - f.x, f.y);
    return f;
}
`;

const CODE = `
vec2 f = toFrame(cogl_tex_coord_in[0].xy * size);
vec4 color = vec4(0.0);
if (f.x >= rowAt(0.0) && f.x <= rowAt(1.0)) {
    float lo = 0.0;
    float hi = 1.0;
    for (int i = 0; i < 18; i++) {
        float mid = 0.5 * (lo + hi);
        if (rowAt(mid) < f.x)
            lo = mid;
        else
            hi = mid;
    }
    float v = 0.5 * (lo + hi);
    float narrow = max(smooth01(progress / 0.55) * smooth01(v), slideAt(v));
    float low = mix(winC.x, iconC.x, narrow);
    float high = mix(winC.x + winC.y, iconC.x + iconC.y, narrow);
    float u = (f.y - low) / max(high - low, 0.001);
    if (u >= 0.0 && u <= 1.0) {
        vec2 source = fromFrame(vec2(winA.x + v * winA.y, winC.x + u * winC.y));
        color = texture2D(cogl_sampler0, source / size);
    }
}
cogl_color_out = color;
`;

/** The shader, or null when this GNOME version cannot run it. */
const GenieShader = (() => {
    try {
        return GObject.registerClass(class GlassDockGenieShader extends Clutter.ShaderEffect {
            vfunc_get_static_snippet() {
                const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, null);
                snippet.set_replace(CODE);
                return snippet;
            }
        });
    } catch (e) {
        console.warn(`Glass Dock: the genie effect is not available: ${e.message}`);
        return null;
    }
})();

export const GENIE_SUPPORTED = GenieShader !== null;

export class Genie {
    /**
     * @param {Gio.Settings} settings the extension's settings
     * @param {Gio.Settings} interfaceSettings org.gnome.desktop.interface
     */
    constructor(settings, interfaceSettings) {
        this._settings = settings;
        this._interfaceSettings = interfaceSettings;
        this._running = new Map(); // window actor -> {timeline, finish}
        const wm = global.window_manager;

        // Take over minimize and unminimize from GNOME Shell's own handlers.
        this._blocked = ['minimize', 'unminimize']
            .map(signalId => GObject.signal_handler_find(wm, {signalId}))
            .filter(id => id > 0);
        this._blocked.forEach(id => GObject.signal_handler_block(wm, id));
        wm.connectObject(
            'minimize', (shellwm, actor) => this._onMinimize(shellwm, actor),
            'unminimize', (shellwm, actor) => this._onUnminimize(shellwm, actor),
            'kill-window-effects', (shellwm, actor) => this._finish(actor),
            this);
    }

    /** Whether the genie applies to this window right now. */
    _applies(actor) {
        const window = actor.meta_window;
        if (!GenieShader || !this._settings.get_boolean('genie-effect') ||
            !this._interfaceSettings.get_boolean('enable-animations') ||
            !global.backend.is_rendering_hardware_accelerated())
            return false;
        if (St.ReducedMotion && St.Settings.get().reduced_motion === St.ReducedMotion.REDUCE)
            return false;
        if (!WINDOW_TYPES.includes(window.get_window_type()))
            return false;
        const [ok] = window.get_icon_geometry();
        return ok;
    }

    _onMinimize(shellwm, actor) {
        if (!this._applies(actor)) {
            Main.wm._minimizeWindow(shellwm, actor);
            return;
        }
        this._run(actor, false, () => shellwm.completed_minimize(actor));
    }

    _onUnminimize(shellwm, actor) {
        if (!this._applies(actor)) {
            Main.wm._unminimizeWindow(shellwm, actor);
            return;
        }
        // Back where the window belongs (hidden: the overlay shows it).
        const rect = actor.meta_window.get_buffer_rect();
        actor.set_position(rect.x, rect.y);
        actor.set_scale(1, 1);
        actor.show();
        this._run(actor, true, () => shellwm.completed_unminimize(actor));
    }

    /**
     * @param {Meta.WindowActor} actor
     * @param {boolean} reverse true when the window comes out of the icon
     * @param {Function} complete tells Mutter the effect is over
     */
    _run(actor, reverse, complete) {
        this._finish(actor);
        const [, icon] = actor.meta_window.get_icon_geometry();
        const [wx, wy] = actor.get_position();
        const [ww, wh] = actor.get_size();

        // Where the icon is, seen from the window.
        let direction = 'down';
        const iconCenterX = icon.x + icon.width / 2;
        if (iconCenterX < wx && icon.y + icon.height > wy)
            direction = 'left';
        else if (iconCenterX > wx + ww && icon.y + icon.height > wy)
            direction = 'right';

        // The overlay covers the window and the icon.
        const ox = Math.floor(Math.min(wx, icon.x));
        const oy = Math.floor(Math.min(wy, icon.y));
        const width = Math.ceil(Math.max(wx + ww, icon.x + icon.width)) - ox;
        const height = Math.ceil(Math.max(wy + wh, icon.y + icon.height)) - oy;
        const overlay = new Clutter.Actor({name: OVERLAY_NAME, x: ox, y: oy, width, height, reactive: false});
        overlay.add_child(new Clutter.Clone({source: actor, x: wx - ox, y: wy - oy, width: ww, height: wh}));
        global.window_group.insert_child_above(overlay, actor);

        const shader = new GenieShader();
        const win = {x: wx - ox, y: wy - oy, w: ww, h: wh};
        const ico = {x: icon.x - ox, y: icon.y - oy, w: icon.width, h: icon.height};
        let frame;
        switch (direction) {
        case 'left':
            frame = r => [[width - (r.x + r.w), r.w], [r.y, r.h]];
            break;
        case 'right':
            frame = r => [[r.x, r.w], [r.y, r.h]];
            break;
        default:
            frame = r => [[r.y, r.h], [r.x, r.w]];
        }
        const [winA, winC] = frame(win);
        const [iconA, iconC] = frame(ico);
        shader.set_uniform_float('size', 2, [width, height]);
        shader.set_uniform_float('winA', 2, winA);
        shader.set_uniform_float('winC', 2, winC);
        shader.set_uniform_float('iconA', 2, iconA);
        shader.set_uniform_float('iconC', 2, iconC);
        shader.set_uniform_float('dir', 1, [DIRECTIONS[direction]]);
        const setProgress = t => {
            overlay.genieProgress = t;
            shader.set_uniform_float('progress', 1, [t]);
            overlay.queue_redraw();
        };
        setProgress(reverse ? 1 : 0);
        overlay.add_effect(shader);
        // The clone draws the window; the window itself stays out of sight.
        actor.opacity = 0;

        const timeline = new Clutter.Timeline({actor: overlay, duration: DURATION});
        timeline.connect('new-frame', () => {
            const t = timeline.get_progress();
            setProgress(reverse ? 1 - t : t);
        });
        let actorGone = false;
        const finish = () => {
            if (this._running.get(actor)?.timeline !== timeline)
                return;
            this._running.delete(actor);
            timeline.stop();
            overlay.destroy();
            if (!actorGone) {
                actor.opacity = 255;
                complete();
            }
        };
        timeline.connect('completed', finish);
        // The window can go away in the middle of the effect.
        actor.connectObject('destroy', () => {
            actorGone = true;
            finish();
        }, overlay);
        this._running.set(actor, {timeline, finish});
        timeline.start();
    }

    /** Ends an actor's effect at once (Mutter's kill-window-effects, disable). */
    _finish(actor) {
        this._running.get(actor)?.finish();
    }

    destroy() {
        for (const {finish} of [...this._running.values()])
            finish();
        const wm = global.window_manager;
        wm.disconnectObject(this);
        this._blocked.forEach(id => GObject.signal_handler_unblock(wm, id));
        this._blocked = [];
    }
}
