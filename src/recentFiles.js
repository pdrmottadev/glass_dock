// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 pdrmottadev
//
// Generated with AI for personal use.
// Do NOT upload to extensions.gnome.org (EGO) unless you understand JavaScript
// and can maintain this code.

// Recent files per app ("jump lists"), from the list GTK apps keep in
// ~/.local/share/recently-used.xbel. GLib reads that format, so the Shell
// does not need GTK for it.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import {isCancelled} from './utils.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether a recent-files entry (app name, command) belongs to an app. */
function matcherFor(app) {
    const name = app.get_name().toLowerCase();
    const executable = app.get_app_info()?.get_executable();
    const exe = executable ? GLib.path_get_basename(executable) : null;
    const exeRe = exe && exe.length > 2
        ? new RegExp(`(^|[\\s'"/])${escapeRegExp(exe)}([\\s'"]|$)`) : null;
    const id = app.get_id().replace(/\.desktop$/, '');
    return (entryName, command) => {
        if (entryName.toLowerCase() === name)
            return true;
        if (exeRe?.test(command))
            return true;
        // Flatpaks record "flatpak run … org.example.App".
        return id.includes('.') && command.includes(id);
    };
}

/** Icon for a recent file, from its name (no disk access). */
export function recentFileIcon(uri) {
    const name = Gio.File.new_for_uri(uri).get_basename() ?? '';
    const [type] = Gio.content_type_guess(name, null);
    return Gio.content_type_get_icon(type);
}

/** Display name of a recent file. */
export function recentFileName(uri) {
    return GLib.filename_display_basename(Gio.File.new_for_uri(uri).get_path() ?? uri);
}

/** Opens a file with a specific app. */
export function openWith(app, uri) {
    try {
        app.get_app_info().launch_uris([uri], global.create_app_launch_context(0, -1));
    } catch (e) {
        console.warn(`Glass Dock: cannot open ${uri} with ${app.get_id()}: ${e.message}`);
    }
}

/** Emits 'changed' when the list of recent files changes. */
export class RecentFiles extends Signals.EventEmitter {
    constructor() {
        super();
        this._file = Gio.File.new_for_path(
            GLib.build_filenamev([GLib.get_user_data_dir(), 'recently-used.xbel']));
        this._bookmarks = null;
        this._loading = null;
        this._cancellable = new Gio.Cancellable();
        try {
            this._monitor = this._file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._monitor.connect('changed', () => {
                this._bookmarks = null;
                this._load().then(() => this.emit('changed')).catch(logError);
            });
        } catch (e) {
            console.warn(`Glass Dock: cannot watch recent files: ${e.message}`);
        }
        this._load().catch(logError);
    }

    _load() {
        this._loading ??= (async () => {
            const bookmarks = new GLib.BookmarkFile();
            try {
                const [contents] = await this._file.load_contents_async(this._cancellable);
                bookmarks.load_from_data(contents);
            } catch (e) {
                if (isCancelled(e))
                    return;
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    console.warn(`Glass Dock: cannot read recent files: ${e.message}`);
            }
            this._bookmarks = bookmarks;
        })().finally(() => {
            this._loading = null;
        });
        return this._loading;
    }

    /**
     * An app's recent local files that still exist, newest first. Returns
     * an empty list until the file has been read ('changed' follows).
     *
     * @param {Shell.App} app
     * @param {number} limit
     * @returns {string[]} URIs
     */
    filesFor(app, limit) {
        const bookmarks = this._bookmarks;
        if (!bookmarks)
            return [];
        const matches = matcherFor(app);
        const found = [];
        for (const uri of bookmarks.get_uris()) {
            if (!uri.startsWith('file://'))
                continue;
            let names;
            try {
                names = bookmarks.get_applications(uri);
            } catch {
                continue; // an entry without applications
            }
            for (const name of names) {
                let command, stamp;
                try {
                    [, command, , stamp] = bookmarks.get_application_info(uri, name);
                } catch {
                    continue; // malformed entry
                }
                if (matches(name, command ?? '')) {
                    found.push({uri, time: stamp?.to_unix() ?? 0});
                    break;
                }
            }
        }
        found.sort((a, b) => b.time - a.time);
        const result = [];
        for (const {uri} of found) {
            if (result.length >= limit)
                break;
            if (Gio.File.new_for_uri(uri).query_exists(null))
                result.push(uri);
        }
        return result;
    }

    destroy() {
        this._cancellable.cancel();
        this._monitor?.cancel();
    }
}
