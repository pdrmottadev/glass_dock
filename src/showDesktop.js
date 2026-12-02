// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 pdrmottadev
//
// Generated with AI for personal use.
// Do NOT upload to extensions.gnome.org (EGO) unless you understand JavaScript
// and can maintain this code.

// Show Desktop: minimizes the windows on the current workspace, and a second
// click brings back the ones it minimized.
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {DockItem, menuSideFor} from './dockItem.js';

export const ShowDesktopItem = GObject.registerClass(
class ShowDesktopItem extends DockItem {
    _init(dock) {
        super._init(dock);
        this.itemKey = 'show-desktop';
        this.setRunning(false);
        this._minimized = []; // what the last click minimized
    }

    createIconActor(size) {
        // A screen reads as "desktop"; Adwaita's user-desktop is a folder.
        return new St.Icon({
            icon_name: 'video-display',
            fallback_icon_name: 'user-desktop',
            icon_size: size,
            style_class: 'glass-dock-icon',
        });
    }

    get labelText() {
        return _('Show Desktop');
    }

    /** This workspace's windows on this dock, most recently used first. */
    _windows() {
        const workspace = global.workspace_manager.get_active_workspace();
        return global.display.get_tab_list(Meta.TabList.NORMAL, workspace)
            .filter(w => this._dock.ownsWindow(w));
    }

    vfunc_clicked() {
        this._dock.hideTooltip();
        this._dock.closeHoverPopup();
        const windows = this._windows();
        const visible = windows.filter(w => !w.minimized && w.can_minimize());
        if (visible.length) {
            this._minimized = visible;
            visible.forEach(w => w.minimize());
            return;
        }
        // Nothing opened since: bring back what this button minimized.
        const hidden = this._minimized.filter(w => windows.includes(w) && w.minimized);
        this._minimized = [];
        if (!hidden.length)
            return;
        // Least recent first, so the most recent ends up on top with focus.
        for (const w of hidden.slice(1).reverse())
            w.unminimize();
        Main.activateWindow(hidden[0], global.get_current_time());
    }

    createMenu() {
        const menu = new PopupMenu.PopupMenu(this, 0.5, menuSideFor(this._dock.geom.position));
        menu.addAction(_('Remove from Dock'), () => this._dock.settings.set_boolean('show-desktop-button', false));
        return menu;
    }
});
