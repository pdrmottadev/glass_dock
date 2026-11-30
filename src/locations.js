// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 pdrmottadev
//
// Generated with AI for personal use.
// Do NOT upload to extensions.gnome.org (EGO) unless you understand JavaScript
// and can maintain this code.

// Files, folders and web links pinned to the dock. Clicking one opens it
// with its default app.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {DockItem, menuSideFor} from './dockItem.js';
import {isCancelled, launchUri} from './utils.js';

export function isWebUri(uri) {
    return /^https?:\/\//i.test(uri);
}

/** Short name for a pinned location: the file name or the site's host. */
export function locationLabel(uri) {
    if (isWebUri(uri)) {
        try {
            return GLib.Uri.parse(uri, GLib.UriFlags.NONE).get_host().replace(/^www\./, '');
        } catch {
            return uri; // not a valid URI after all
        }
    }
    return Gio.File.new_for_uri(uri).get_basename() ?? uri;
}

/** Removes a location from the pinned list. */
export function unpinLocation(settings, uri) {
    settings.set_strv('pinned-locations', settings.get_strv('pinned-locations').filter(u => u !== uri));
}

/** Adds a location to the pinned list, once. */
export function pinLocation(settings, uri) {
    const uris = settings.get_strv('pinned-locations');
    if (!uris.includes(uri))
        settings.set_strv('pinned-locations', [...uris, uri]);
}

export const LocationItem = GObject.registerClass(
class LocationItem extends DockItem {
    _init(dock, uri) {
        this._uri = uri; // before super._init(): labelText and the icon need it
        super._init(dock);
        this.itemKey = `location:${uri}`;
        this.setRunning(false);
        this._cancellable = new Gio.Cancellable();
        this._loadIcon().catch(logError);
    }

    createIconActor(size) {
        return new St.Icon({
            gicon: Gio.ThemedIcon.new(isWebUri(this._uri) ? 'web-browser' : 'text-x-generic'),
            icon_size: size,
            style_class: 'glass-dock-icon',
        });
    }

    get labelText() {
        return locationLabel(this._uri);
    }

    get uri() {
        return this._uri;
    }

    /** The file's own icon (or thumbnail), or the default browser's for links. */
    async _loadIcon() {
        if (isWebUri(this._uri)) {
            const browser = Gio.AppInfo.get_default_for_uri_scheme('https');
            if (browser?.get_icon())
                this._iconActor.gicon = browser.get_icon();
            return;
        }
        try {
            const info = await Gio.File.new_for_uri(this._uri).query_info_async(
                'standard::icon,thumbnail::path,thumbnail::is-valid',
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, this._cancellable);
            const thumb = info.get_attribute_byte_string('thumbnail::path');
            if (thumb && info.get_attribute_boolean('thumbnail::is-valid'))
                this._iconActor.gicon = Gio.FileIcon.new(Gio.File.new_for_path(thumb));
            else if (info.get_icon())
                this._iconActor.gicon = info.get_icon();
        } catch (e) {
            if (!isCancelled(e))
                this._iconActor.gicon = Gio.ThemedIcon.new('action-unavailable-symbolic');
        }
    }

    vfunc_clicked() {
        this._dock.hideTooltip();
        this._dock.closeHoverPopup();
        launchUri(this._uri);
    }

    createMenu() {
        const menu = new PopupMenu.PopupMenu(this, 0.5, menuSideFor(this._dock.geom.position));
        menu.addAction(_('Open'), () => launchUri(this._uri));
        menu.addAction(_('Remove from Dock'), () => unpinLocation(this._dock.settings, this._uri));
        return menu;
    }

    _onDestroy() {
        this._cancellable.cancel();
        super._onDestroy();
    }
});
