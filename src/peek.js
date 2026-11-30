// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 pdrmottadev
//
// Generated with AI for personal use.
// Do NOT upload to extensions.gnome.org (EGO) unless you understand JavaScript
// and can maintain this code.

// Window peek: while the pointer rests on a window preview, every other
// window fades out so that one shows on its own. The stacking order is not
// touched, and everything fades back when the pointer leaves.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

const PEEK_DELAY_MS = 400;
const FADE_TIME = 200;

export class WindowPeek {
    /** @param {Dock} dock */
    constructor(dock) {
        this._dock = dock;
        this._timerId = 0;
        this._faded = new Map(); // window actor -> opacity before the peek
        this._target = null;
    }

    get active() {
        return this._target !== null;
    }

    get target() {
        return this._target;
    }

    /** A preview gained or lost the pointer. */
    hover(metaWindow, hovered) {
        this._cancel();
        if (!hovered) {
            this.end();
            return;
        }
        if (!this._dock.settings.get_boolean('window-peek'))
            return;
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PEEK_DELAY_MS, () => {
            this._timerId = 0;
            this._start(metaWindow);
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancel() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
    }

    _start(metaWindow) {
        const workspace = global.workspace_manager.get_active_workspace();
        if (metaWindow.minimized || !metaWindow.located_on_workspace(workspace))
            return;
        this._target = metaWindow;
        for (const actor of global.get_window_actors()) {
            const window = actor.meta_window;
            if (window.get_window_type() === Meta.WindowType.DESKTOP)
                continue;
            if (window === metaWindow) {
                // It may have been faded by a previous peek.
                if (this._faded.has(actor))
                    this._restore(actor);
                continue;
            }
            if (!this._faded.has(actor)) {
                this._faded.set(actor, actor.opacity);
                actor.connectObject('destroy', () => this._faded.delete(actor), this);
            }
            this._dock.ease(actor, {opacity: 0, duration: FADE_TIME, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    _restore(actor, animate = true) {
        const opacity = this._faded.get(actor);
        this._faded.delete(actor);
        actor.disconnectObject(this);
        if (animate)
            this._dock.ease(actor, {opacity, duration: FADE_TIME, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        else
            actor.opacity = opacity;
    }

    /** Brings every window back. */
    end(animate = true) {
        this._cancel();
        this._target = null;
        for (const actor of [...this._faded.keys()])
            this._restore(actor, animate);
    }

    destroy() {
        this.end(false);
    }
}
