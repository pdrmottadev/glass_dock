// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 pdrmottadev
//
// Generated with AI for personal use.
// Do NOT upload to extensions.gnome.org (EGO) unless you understand JavaScript
// and can maintain this code.

// Counts the notifications each app has in GNOME's message tray, for badges
// on apps that do not publish a count of their own (LauncherEntry).
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

/** Desktop file id of the app a notification source belongs to, or null. */
function appIdOf(source) {
    const app = source.app ?? source._app ?? null;
    if (app)
        return app.get_id();
    const id = source.policy?.id;
    if (!id)
        return null;
    return Shell.AppSystem.get_default().lookup_app(`${id}.desktop`)?.get_id() ?? null;
}

/** Emits 'changed' with an app id whenever that app's count changes. */
export class NotificationCounts extends Signals.EventEmitter {
    constructor() {
        super();
        this._sources = new Map(); // source -> app id (null when unknown)
        Main.messageTray.connectObject(
            'source-added', (tray, source) => this._add(source),
            'source-removed', (tray, source) => this._remove(source),
            this);
        Main.messageTray.getSources().forEach(source => this._add(source));
    }

    _add(source) {
        if (this._sources.has(source))
            return;
        this._sources.set(source, appIdOf(source));
        source.connectObject('notify::count', () => this._update(source), this);
        this._update(source);
    }

    _remove(source) {
        const appId = this._sources.get(source);
        source.disconnectObject(this);
        this._sources.delete(source);
        if (appId)
            this.emit('changed', appId);
    }

    _update(source) {
        // Some sources learn their app after being added.
        const appId = appIdOf(source);
        const previous = this._sources.get(source);
        this._sources.set(source, appId);
        if (previous && previous !== appId)
            this.emit('changed', previous);
        if (appId)
            this.emit('changed', appId);
    }

    /** Notifications an app has in the message tray. */
    count(appId) {
        let count = 0;
        for (const [source, id] of this._sources) {
            if (id === appId)
                count += source.count;
        }
        return count;
    }

    destroy() {
        Main.messageTray.disconnectObject(this);
        for (const source of this._sources.keys())
            source.disconnectObject(this);
        this._sources.clear();
    }
}
