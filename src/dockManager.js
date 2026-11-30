// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 pdrmottadev
//
// Generated with AI for personal use.
// Do NOT upload to extensions.gnome.org (EGO) unless you understand JavaScript
// and can maintain this code.

// Owns the dock's lifetime: creates it, rebuilds it on settings or monitor
// changes, and hides GNOME's own Dash in the overview while enabled.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {AppsModel} from './appsModel.js';
import {Dock} from './dock.js';
import {Genie} from './genie.js';
import {LauncherEntries} from './launcherApi.js';
import {MediaPlayers} from './mpris.js';
import {NotificationCounts} from './notificationBadges.js';
import {RecentFiles} from './recentFiles.js';
import {rememberIconSize} from './styles.js';

const REBUILD_DELAY_MS = 150;

// Keys that don't need the dock to be rebuilt (handled live elsewhere).
const LIVE_KEYS = new Set([
    'style-icon-sizes',
    'genie-effect',
    'window-peek',
    'recent-files',
    'recent-apps',
    'show-recent-apps',
    'recent-apps-count',
    'downloads-view',
    'click-action',
    'multi-window-action',
    'bounce-on-launch',
    'magnification-in-time',
    'magnification-out-time',
    'magnification-follow-time',
    'magnification-spread',
    'magnification-elasticity',
]);

// Other docks that would show up next to ours.
const CONFLICTING_DOCKS = [
    'dash-to-dock@micxgx.gmail.com',
    'ubuntu-dock@ubuntu.com',
    'dash-to-panel@jderose9.github.com',
];

export class DockManager {
    constructor(extension) {
        this._settings = extension.getSettings();
        this._interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._model = new AppsModel(this._settings);
        this._launcher = new LauncherEntries();
        this._notifications = new NotificationCounts();
        this._media = new MediaPlayers();
        this._recent = new RecentFiles();
        this._genie = new Genie(this._settings, this._interfaceSettings);
        this._docks = [];
        this._rebuildId = 0;
        this._warnedConflicts = new Set();

        this._settings.connectObject('changed', (s, key) => {
            if (!LIVE_KEYS.has(key))
                this._queueRebuild();
            // Each style keeps the icon size picked while using it.
            if (key === 'icon-size')
                rememberIconSize(this._settings);
        }, this);
        this._interfaceSettings.connectObject(
            'changed::color-scheme', () => this._queueRebuild(),
            'changed::accent-color', () => this._queueRebuild(),
            this);
        Main.layoutManager.connectObject('monitors-changed', () => this._queueRebuild(), this);
        Main.extensionManager.connectObject('extension-state-changed',
            () => this._checkConflicts(), this);

        this._hideOverviewDash();

        if (Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', () => this._build(), this);
        else
            this._build();
    }

    get _dark() {
        return this._interfaceSettings.get_string('color-scheme') === 'prefer-dark';
    }

    _build() {
        this._docks.forEach(dock => dock.destroy());
        const options = {
            dark: this._dark,
            interfaceSettings: this._interfaceSettings,
            launcher: this._launcher,
            notifications: this._notifications,
            media: this._media,
            recent: this._recent,
        };
        // One dock per monitor, or one on the chosen monitor.
        const monitors = this._settings.get_boolean('multi-monitor')
            ? Main.layoutManager.monitors.map(m => m.index) : [null];
        this._docks = monitors.map(monitorIndex =>
            new Dock(this._settings, this._model, {...options, monitorIndex}));
        this._syncOverviewDashSpace();
        this._checkConflicts();
    }

    /** Tells the user (once per extension) when another dock is enabled too. */
    _checkConflicts() {
        for (const uuid of CONFLICTING_DOCKS) {
            const extension = Main.extensionManager.lookup(uuid);
            if (extension?.state !== ExtensionState.ACTIVE || this._warnedConflicts.has(uuid))
                continue;
            this._warnedConflicts.add(uuid);
            Main.notify(_('Another dock is enabled'),
                _('%s is enabled too. Disable it to avoid two docks on screen.')
                    .format(extension.metadata.name));
        }
    }

    _queueRebuild() {
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        this._rebuildId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REBUILD_DELAY_MS, () => {
            this._rebuildId = 0;
            this._build();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideOverviewDash() {
        this._dashWasVisible = Main.overview.dash.visible;
        Main.overview.dash.hide();
    }

    // With a bottom dock, keep the overview's dash slot empty so the dock
    // sits there; with a side dock, give that space back to the overview.
    _syncOverviewDashSpace() {
        const bottom = this._settings.get_string('position') === 'bottom';
        Main.overview.dash.set_height(bottom ? -1 : 0);
    }

    _restoreOverviewDash() {
        Main.overview.dash.set_height(-1);
        if (this._dashWasVisible)
            Main.overview.dash.show();
    }

    destroy() {
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        this._settings.disconnectObject(this);
        this._interfaceSettings.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.extensionManager.disconnectObject(this);

        this._docks.forEach(dock => dock.destroy());
        this._docks = [];
        this._model.destroy();
        this._model = null;
        this._launcher.destroy();
        this._launcher = null;
        this._notifications.destroy();
        this._notifications = null;
        this._media.destroy();
        this._media = null;
        this._recent.destroy();
        this._recent = null;
        this._genie.destroy();
        this._genie = null;

        this._restoreOverviewDash();
        this._settings = null;
        this._interfaceSettings = null;
        this._warnedConflicts.clear();
    }
}
