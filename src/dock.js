// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 pdrmottadev
//
// Generated with AI for personal use.
// Do NOT upload to extensions.gnome.org (EGO) unless you understand JavaScript
// and can maintain this code.

// The dock itself: actors, layout, magnification, tooltips and DnD.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {AutoHide} from './autohide.js';
import {DockAppIcon, DockAppsButton, DockSeparator} from './dockItem.js';
import {AppExpose} from './expose.js';
import {HoverPopup} from './hoverPopup.js';
import {LIQUID_GLASS_SUPPORTED, LiquidGlass} from './liquidGlass.js';
import {LocationItem} from './locations.js';
import {WindowPeek} from './peek.js';
import {computeLayout, stepSpring} from './magnifier.js';
import {FolderStack, downloadsDir} from './stacks.js';
import {ShowDesktopItem} from './showDesktop.js';
import {styleFor} from './styles.js';
import {TrashItem} from './trash.js';
import {EdgeGeometry, getAppFromSource, iconColor} from './utils.js';
import {WindowPreviewsPopup} from './windowPreviews.js';

const EDGE_MARGIN = 8;
// A critically damped spring is within 0.4% of its target after 7.7 / rate
// seconds, which turns the times in the settings into spring stiffness.
const SETTLE_FACTOR = 7.7;
const ZOOM_SETTLED = 0.004;
const FOCUS_SETTLED = 0.25; // px
// Elasticity 100 is a damping ratio of 0.45, about 20% of overshoot.
const MAX_DAMPING_LOSS = 0.55;
const MAX_ZOOM_OVERSHOOT = 1.25;
const SLIDE_TIME = 240;
const TOOLTIP_GAP = 10;
const MIN_ICON_SIZE = 24;
const MIN_SPACING = 4;

/** Index of the monitor chosen in settings (by connector), or the primary one. */
function resolveMonitorIndex(connector) {
    const layout = Main.layoutManager;
    if (!connector)
        return layout.primaryIndex;
    const index = global.backend.get_monitor_manager().get_monitor_for_connector(connector);
    return index >= 0 && index < layout.monitors.length ? index : layout.primaryIndex;
}

export class Dock {
    constructor(settings, model, {dark, interfaceSettings, launcher, notifications, media, recent,
        monitorIndex = null}) {
        this.settings = settings;
        this._interfaceSettings = interfaceSettings;
        this._model = model;
        this._dark = dark;
        this.launcher = launcher;
        this.notifications = notifications;
        this.media = media;
        this.recent = recent;
        this._hoverFrozen = false; // zoom held while the pointer is on the hover popup
        this.style = styleFor(settings.get_string('dock-style'));

        this.monitorIndex = monitorIndex ?? resolveMonitorIndex(settings.get_string('monitor-connector'));
        // With a dock on every monitor, each can stick to its own windows.
        this.multiMonitor = monitorIndex !== null;
        this._isolateMonitor = this.multiMonitor && settings.get_boolean('isolate-monitors');
        this._isolateWorkspace = settings.get_boolean('isolate-workspaces');
        this.monitor = Main.layoutManager.monitors[this.monitorIndex];
        this.geom = new EdgeGeometry(settings.get_string('position'));
        this.metrics = this._computeMetrics(settings.get_int('icon-size'));

        this.dragging = false;
        this._draggedItem = null;
        this._placeholderIndex = null;
        this._menuOpenCount = 0;
        this._menuPending = false;
        this._popupOpen = false;
        this._magFrozen = false; // zoom held in place while a popup is open
        this._shown = true;
        this._pointer = null; // [x, y] stage coords
        this._relayoutId = 0;
        this._dropLaterId = 0;
        this._lastLayout = null;
        this._iconGeometryKey = '';
        this._tooltipItem = null;
        this._items = [];
        this._itemMap = new Map();
        this._iconColors = new Map();

        this._buildActors();
        this.peek = new WindowPeek(this);
        this._hoverPopup = new HoverPopup(this);

        this._readMotionSettings();
        this.settings.connectObject(
            'changed::magnification-in-time', () => this._readMotionSettings(),
            'changed::magnification-out-time', () => this._readMotionSettings(),
            'changed::magnification-follow-time', () => this._readMotionSettings(),
            'changed::magnification-elasticity', () => this._readMotionSettings(),
            'changed::magnification-spread', () => {
                this.metrics = this._computeMetrics(this.metrics.iconSize, this.metrics.spacing);
                this.queueRelayout();
            },
            this);

        this._model.connectObject('changed', () => this._rebuildItems(true), this);
        // Side docks keep clear of the top bar, which can change size or hide.
        if (this.geom.vertical) {
            Main.layoutManager.panelBox.connectObject(
                'notify::height', () => this._onTopBarChanged(),
                'notify::visible', () => this._onTopBarChanged(),
                this);
        }
        global.display.connectObject(
            'window-demands-attention', (d, w) => this._onUrgent(w),
            'window-marked-urgent', (d, w) => this._onUrgent(w),
            this);
        // Windows moving between monitors change which dock owns them.
        if (this.isolating || this.multiMonitor) {
            global.display.connectObject(
                'window-entered-monitor', () => this._queueWindowsMoved(),
                'window-left-monitor', () => this._queueWindowsMoved(),
                this);
            global.workspace_manager.connectObject(
                'active-workspace-changed', () => this._queueWindowsMoved(),
                'workspace-added', () => this._watchWorkspaces(),
                'workspace-removed', () => this._watchWorkspaces(),
                this);
            this._watchWorkspaces();
        }

        this._dragMonitor = {dragMotion: this._onDragMotion.bind(this)};
        DND.addDragMonitor(this._dragMonitor);

        this._rebuildItems(false);
        this._autohide = new AutoHide(this);
        this._relayout();
    }

    // ---- Setup -----------------------------------------------------------

    /**
     * Sizes derived from an icon size. Icons are always rendered at magSize
     * (from settings) and scaled down, so magSize does not follow iconSize.
     */
    _computeMetrics(iconSize, spacingOverride = null) {
        const configured = this.settings.get_int('icon-size');
        const magEnabled = this.settings.get_boolean('magnification-enabled');
        const magSize = magEnabled
            ? Math.max(configured, this.settings.get_int('magnification-size'))
            : configured;
        const style = this.style;
        const pad = Math.round(Math.max(style.panel ? 5 : 7, iconSize * style.padFactor));
        const spacing = spacingOverride ?? Math.round(Math.max(MIN_SPACING, iconSize * style.spacingFactor));
        const thickness = iconSize + 2 * pad;
        return {
            iconSize,
            magSize,
            magEnabled: magEnabled && magSize > iconSize,
            pad,
            spacing,
            endPad: Math.round(pad * 0.75),
            dotSize: Math.max(4, Math.round(iconSize / 12)),
            separatorSize: Math.round(Math.max(12, iconSize * 0.36)),
            thickness,
            zone: magEnabled ? magSize - iconSize : 0,
            radius: style.panel ? 0 : Math.round(thickness * style.radiusFactor),
            influence: (iconSize + spacing) * this.settings.get_double('magnification-spread'),
            margin: style.panel ? 0 : EDGE_MARGIN,
        };
    }

    _buildActors() {
        const mon = this.monitor;

        // Non-reactive holder anchored at the monitor origin; children use
        // monitor-local coordinates. It is only 1x1 px on purpose: DnD picks
        // with PickMode.ALL, so a monitor-sized actor would swallow every drop
        // target underneath it. trackFullscreen hides it in fullscreen.
        this._outer = new St.Widget({
            name: 'glassDockOuter',
            style_class: ['glass-dock-root', this.styleClass, this._dark ? 'glass-dock-dark' : '']
                .filter(Boolean).join(' '),
            reactive: false,
            x: mon.x,
            y: mon.y,
            width: 1,
            height: 1,
        });
        Main.layoutManager.addChrome(this._outer, {trackFullscreen: true});
        // The Shell may destroy its chrome on shutdown before disable() runs.
        this._outer.connect('destroy', () => {
            this._destroyed = true;
        });

        // The reactive dock (bar + magnification zone).
        this._actor = new St.Widget({
            name: 'glassDock',
            style_class: `glass-dock glass-dock-${this.geom.position}${this.style.panel ? ' glass-dock-panel' : ''}`,
            reactive: true,
            track_hover: true,
        });
        this._actor._delegate = this; // DnD drop target
        this._outer.add_child(this._actor);

        // Blurred backdrop, inset a bit so its square corners stay hidden
        // behind the rounded glass.
        this._blur = new St.Widget({style_class: 'glass-dock-blur'});
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        if (this.settings.get_boolean('blur-enabled')) {
            this._blur.add_effect_with_name('blur', new Shell.BlurEffect({
                mode: Shell.BlurMode.BACKGROUND,
                radius: 28 * scale,
                brightness: this._dark ? 0.85 : 1.0,
            }));
        } else {
            this._blur.hide();
        }
        if (this._wantsLiquidGlass()) {
            // The normal blur stands in while the windows are hidden (overview).
            this._liquid = new LiquidGlass({
                blurRadius: Math.round(8 * scale),
                strength: this.settings.get_int('liquid-glass-strength') / 100,
                dark: this._dark,
                onLiveChanged: live => {
                    this._blur.visible = !live;
                },
            });
            this._blur.visible = !this._liquid.live;
        }
        this._actor.add_child(this._blur);
        if (this._liquid) {
            this._actor.add_child(this._liquid.actor);
            // The cloned windows must stay lined up while the dock slides.
            this._actor.connect('notify::translation-x', () => this._liquid?.syncClone(this._stageOrigin()));
            this._actor.connect('notify::translation-y', () => this._liquid?.syncClone(this._stageOrigin()));
        }

        if (this.shelfActive) {
            // The shelf is a trapezoid, which CSS cannot draw.
            this._background = new St.DrawingArea({style_class: 'glass-dock-shelf'});
            this._background.connect('repaint', area => this._paintShelf(area));
        } else {
            this._background = new St.Widget({
                style_class: 'glass-dock-background',
                style: this._backgroundStyle(),
            });
        }
        this._actor.add_child(this._background);

        this._itemsLayer = new St.Widget();
        this._actor.add_child(this._itemsLayer);

        this._tooltip = new St.Label({style_class: 'glass-dock-tooltip', visible: false, opacity: 0});
        this._outer.add_child(this._tooltip);

        // Zoom amount (0..1) and the point on the dock it is centered on. Both
        // are springs, advanced once per frame while they are moving.
        this._magAmount = {value: 0, velocity: 0, target: 0};
        this._focus = {value: null, velocity: 0, target: null};
        this._motion = new Clutter.Timeline({actor: this._actor, duration: 1000, repeat_count: -1});
        this._motion.connect('new-frame', () => this._stepMotion());

        this._actor.connect('motion-event', (actor, event) => {
            this._liquid?.setPointer(event.get_coords());
            if (this._magFrozen)
                return Clutter.EVENT_PROPAGATE;
            this._pointer = event.get_coords();
            if (this.metrics.magEnabled && !this.dragging)
                this._aimFocus();
            return Clutter.EVENT_PROPAGATE;
        });
        this._actor.connect('notify::hover', () => {
            if (!this._actor.hover)
                this._liquid?.setPointer(null);
            this._onHoverChanged();
        });

        // Reserve screen space when the dock never hides.
        if (this.settings.get_string('autohide-mode') === 'never') {
            this._struts = new St.Widget({reactive: false});
            Main.layoutManager.addChrome(this._struts, {affectsStruts: true, trackFullscreen: true});
            // DnD picks with PickMode.ALL, so keep this invisible actor below
            // the windows and the overview, where it can never cover a drop target.
            Main.layoutManager.uiGroup.set_child_below_sibling(this._struts, global.window_group);
            this._updateStruts();
        }
    }

    _updateStruts() {
        if (!this._struts)
            return;
        const mon = this.monitor;
        const depth = this.metrics.margin + this.metrics.thickness;
        let x = mon.x, y = mon.y, w = mon.width, h = mon.height;
        switch (this.geom.position) {
        case 'left':
            w = depth;
            break;
        case 'right':
            x = mon.x + mon.width - depth;
            w = depth;
            break;
        default:
            y = mon.y + mon.height - depth;
            h = depth;
        }
        this._struts.set_position(x, y);
        this._struts.set_size(w, h);
    }

    /**
     * Makes the dock fit on the monitor when it is too long: first the gaps
     * between icons close up, so the icons keep the size the user picked;
     * only if that is not enough do the icons shrink. Everything grows back
     * when there is room again.
     */
    _fitMetrics() {
        const configured = this.settings.get_int('icon-size');
        const [lo, hi] = this.mainRange;
        const items = this._items.filter(item => !item._vanishing);
        const needed = metrics => items.reduce((sum, item) => sum + item.getBaseMainSize(metrics), 0) +
            2 * metrics.endPad;
        const available = metrics => hi - lo - 2 * metrics.margin;
        const fits = metrics => needed(metrics) <= available(metrics);

        let metrics = this._computeMetrics(configured);
        if (!fits(metrics)) {
            const tight = this._computeMetrics(configured, MIN_SPACING);
            if (fits(tight)) {
                // The widest gaps that still fit.
                let spacing = metrics.spacing - 1;
                while (spacing > MIN_SPACING && !fits(this._computeMetrics(configured, spacing)))
                    spacing--;
                metrics = this._computeMetrics(configured, spacing);
            } else {
                metrics = tight;
                for (let i = 0; i < 3 && !fits(metrics) && metrics.iconSize > MIN_ICON_SIZE; i++) {
                    const iconSize = Math.max(MIN_ICON_SIZE,
                        Math.floor(metrics.iconSize * available(metrics) / needed(metrics)));
                    metrics = this._computeMetrics(iconSize, MIN_SPACING);
                }
            }
        }

        if (metrics.iconSize === this.metrics.iconSize && metrics.spacing === this.metrics.spacing)
            return;
        this.metrics = metrics;
        if (!this.shelfActive)
            this._background.style = this._backgroundStyle();
        this._updateStruts();
        this._iconGeometryKey = '';
    }

    /**
     * Liquid glass needs the GPU and a GNOME version that can run custom
     * shaders. The shelf keeps its own drawing.
     */
    _wantsLiquidGlass() {
        return this.settings.get_boolean('liquid-glass') && this.settings.get_boolean('blur-enabled') &&
            LIQUID_GLASS_SUPPORTED && global.backend.is_rendering_hardware_accelerated() && !this.shelfActive;
    }

    /**
     * Height of GNOME's top bar on this dock's monitor, or 0. Side docks
     * start below it instead of covering it.
     */
    get topInset() {
        const panelBox = Main.layoutManager.panelBox;
        if (this.monitorIndex !== Main.layoutManager.primaryIndex || !panelBox.visible)
            return 0;
        return Math.max(0, panelBox.y + panelBox.height - this.monitor.y);
    }

    _onTopBarChanged() {
        this._fitMetrics();
        this.queueRelayout();
    }

    /** Range of the main axis the dock may use, in monitor coordinates. */
    get mainRange() {
        const mon = this.monitor;
        if (!this.geom.vertical)
            return [0, mon.width];
        return [Math.min(this.topInset, mon.height), mon.height];
    }

    /** Stage position of the dock actor (the parent of the glass). */
    _stageOrigin() {
        return [
            this.monitor.x + this._actor.x + this._actor.translation_x,
            this.monitor.y + this._actor.y + this._actor.translation_y,
        ];
    }

    get styleClass() {
        return `glass-dock-style-${this.style.id}`;
    }

    /** Whether the glass is drawn as a shelf in perspective. */
    get shelfActive() {
        return this.style.shelf && this.geom.position === 'bottom';
    }

    _glassColor() {
        return this._dark ? [28, 28, 32] : [250, 250, 252];
    }

    _backgroundStyle() {
        const op = this.settings.get_double('glass-opacity');
        const r = this.metrics.radius;
        const clamp = v => Math.max(0, Math.min(1, v)).toFixed(3);
        const [cr, cg, cb] = this._glassColor();
        const top = clamp(op + 0.08);
        const bottom = clamp(op - 0.04);
        let style = `border-radius: ${r}px;` +
            'background-gradient-direction: vertical;' +
            `background-gradient-start: rgba(${cr},${cg},${cb},${top});` +
            `background-gradient-end: rgba(${cr},${cg},${cb},${bottom});`;
        if (this.style.panel) {
            // A bar glued to the edge only has a rim on the side facing the screen.
            const side = {bottom: 'top', left: 'right', right: 'left'}[this.geom.position];
            style += `border-width: 0; border-${side}-width: 1px;`;
        }
        return style;
    }

    /** Height of the shelf slab and how far its back edge is inset. */
    _shelfShape(height) {
        const m = this.metrics;
        const slab = Math.min(height, m.pad + Math.round(m.iconSize * 0.3));
        return {slab, slant: Math.round(slab * 1.2), front: Math.max(2, Math.round(slab * 0.16))};
    }

    _paintShelf(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const {slab, slant, front} = this._shelfShape(h);
        const op = this.settings.get_double('glass-opacity');
        const [r, g, b] = this._glassColor().map(c => c / 255);
        const top = h - slab;

        // Top face, seen from above: narrower at the back.
        cr.moveTo(slant, top);
        cr.lineTo(w - slant, top);
        cr.lineTo(w, h - front);
        cr.lineTo(0, h - front);
        cr.closePath();
        const face = new Cairo.LinearGradient(0, top, 0, h - front);
        face.addColorStopRGBA(0, r, g, b, Math.min(1, op + 0.25));
        face.addColorStopRGBA(1, r, g, b, Math.max(0, op - 0.05));
        cr.setSource(face);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, this._dark ? 0.18 : 0.4);
        cr.setLineWidth(1);
        cr.stroke();

        // Front edge.
        cr.rectangle(0, h - front, w, front);
        cr.setSourceRGBA(1, 1, 1, this._dark ? 0.3 : 0.65);
        cr.fill();

        // Rim along the back edge.
        cr.moveTo(slant, top + 0.5);
        cr.lineTo(w - slant, top + 0.5);
        cr.setSourceRGBA(1, 1, 1, this._dark ? 0.35 : 0.85);
        cr.stroke();
        cr.$dispose();
    }

    // ---- Items -----------------------------------------------------------

    _desiredItems() {
        const s = this.settings;
        const list = [];
        const appsButton = {key: 'apps-button', create: () => new DockAppsButton(this)};
        const showApps = s.get_boolean('show-apps-button');
        if (showApps && !this.style.appsAtEnd)
            list.push(appsButton);

        for (const app of this._model.getPinned())
            list.push({key: `app:${app.get_id()}`, create: () => new DockAppIcon(this, app)});
        for (const app of this._model.getRunningUnpinned().filter(a => this._showsRunningApp(a)))
            list.push({key: `app:${app.get_id()}`, create: () => new DockAppIcon(this, app)});
        if (showApps && this.style.appsAtEnd)
            list.push(appsButton);

        const recent = this._model.getRecent();
        if (recent.length) {
            list.push({key: 'sep:recent', create: () => new DockSeparator(this, 'sep:recent')});
            for (const app of recent)
                list.push({key: `recent:${app.get_id()}`, create: () => new DockAppIcon(this, app)});
        }

        const showDownloads = s.get_boolean('show-downloads');
        const showTrash = s.get_boolean('show-trash');
        const showDesktop = s.get_boolean('show-desktop-button');
        const extraStacks = [...new Set(s.get_strv('extra-stacks'))];
        const locations = [...new Set(s.get_strv('pinned-locations'))];
        if (showDownloads || showTrash || showDesktop || extraStacks.length || locations.length) {
            list.push({key: 'sep:places', create: () => new DockSeparator(this, 'sep:places')});
            for (const uri of locations)
                list.push({key: `location:${uri}`, create: () => new LocationItem(this, uri)});
            if (showDownloads)
                list.push({key: 'downloads', create: () => new FolderStack(this, downloadsDir(), 'downloads')});
            for (const uri of extraStacks) {
                const key = `stack:${uri}`;
                list.push({key, create: () => new FolderStack(this, Gio.File.new_for_uri(uri), key)});
            }
            if (showTrash)
                list.push({key: 'trash', create: () => new TrashItem(this)});
            if (showDesktop)
                list.push({key: 'show-desktop', create: () => new ShowDesktopItem(this)});
        }
        return list;
    }

    _rebuildItems(animate) {
        const desired = this._desiredItems();
        const wanted = new Set(desired.map(d => d.key));

        for (const item of this._items) {
            if (item._vanishing || wanted.has(item.itemKey))
                continue;
            item._vanishing = true;
            this._itemMap.delete(item.itemKey);
            if (this._tooltipItem === item)
                this.hideTooltip();
            // Also runs when the animation is cut short because the dock
            // itself is being destroyed; the item is gone from the list then.
            const done = () => {
                const idx = this._items.indexOf(item);
                if (idx === -1)
                    return;
                this._items.splice(idx, 1);
                item.destroy();
                this.queueRelayout();
            };
            if (animate)
                item.vanish(done);
            else
                done();
        }

        const next = desired.map(d => {
            let item = this._itemMap.get(d.key);
            if (!item) {
                item = d.create();
                item.itemKey = d.key;
                this._itemMap.set(d.key, item);
                this._itemsLayer.add_child(item);
                item.appear(animate);
            }
            return item;
        });

        // Keep vanishing items roughly where they were while they shrink.
        this._items.forEach((item, idx) => {
            if (item._vanishing)
                next.splice(Math.min(idx, next.length), 0, item);
        });
        this._items = next;
        this._fitMetrics();
        this.queueRelayout();
    }

    // ---- Layout ----------------------------------------------------------

    queueRelayout() {
        if (this._relayoutId || this._destroyed)
            return;
        const laters = global.compositor.get_laters();
        this._relayoutId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._relayoutId = 0;
            this._relayout();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Computes where everything goes for a zoom amount, without moving any
     * actor. Positions are exact (not rounded).
     */
    _layoutFor(amount, focus) {
        const m = this.metrics;
        const geom = this.geom;
        const mon = this.monitor;
        const monCross = geom.vertical ? mon.width : mon.height;
        const monMainOrigin = geom.vertical ? mon.y : mon.x;

        // Entries: items plus an optional DnD placeholder gap.
        const entries = this._items.map(item => ({
            item,
            base: item.getBaseMainSize(m) * item.presence.value,
            magnifiable: item.magnifiable && !item._vanishing,
        }));
        if (this._placeholderIndex !== null) {
            const idx = Math.max(0, Math.min(this._placeholderIndex, entries.length));
            entries.splice(idx, 0, {item: null, base: m.iconSize + m.spacing, magnifiable: false});
        }

        const baseLength = entries.reduce((a, e) => a + e.base, 0) + 2 * m.endPad;
        const startAligned = this.style.panel && this.style.align === 'start';
        // Side docks stay below the top bar.
        const [lo, hi] = this.mainRange;
        const baseStart = startAligned ? lo : lo + (hi - lo - baseLength) / 2;

        let pointer = null;
        if (focus !== null && amount > 0)
            pointer = focus - monMainOrigin - baseStart;

        const layout = computeLayout({
            baseSizes: entries.map(e => e.base),
            magnifiable: entries.map(e => e.magnifiable),
            iconSize: m.iconSize,
            padding: m.endPad,
            pointer,
            maxScale: m.magSize / m.iconSize,
            amount,
            radius: m.influence,
        });

        let start = lo;
        if (!startAligned) {
            start = baseStart + layout.anchorShift;
            start = Math.max(lo + m.margin, Math.min(start, hi - layout.length - m.margin));
            if (layout.length > hi - lo - 2 * m.margin)
                start = lo + (hi - lo - layout.length) / 2;
        }

        const zoneWanted = amount > 0 ||
            (this._actor.hover && !this.dragging && !this._menuPending &&
             this._menuOpenCount === 0 && !this._popupOpen);
        const crossTotal = m.thickness + (zoneWanted ? m.zone : 0);
        const [ax, ay] = geom.rect(monCross, start, m.margin, layout.length, crossTotal);

        const placed = entries.map((e, i) => ({
            item: e.item,
            pos: layout.positions[i],
            size: layout.sizes[i],
            base: e.base,
            scale: layout.scales[i],
        }));
        return {placed, start, length: layout.length, crossTotal, ax, ay, baseStart, baseLength, monMainOrigin};
    }

    _relayout() {
        if (this._destroyed)
            return;
        const m = this.metrics;
        const geom = this.geom;
        const monCross = geom.vertical ? this.monitor.width : this.monitor.height;
        const amount = m.magEnabled ? this._magAmount.value : 0;
        const L = this._layoutFor(amount, this._focus.value);
        const {crossTotal} = L;

        // Round each edge once: rounding offsets and sizes at every level
        // adds up and makes icons wobble while the zoom animates. A panel
        // spans the whole monitor whatever its contents.
        const [lo, hi] = this.mainRange;
        const contentStart = Math.round(L.start);
        const mainStart = this.style.panel ? lo : contentStart;
        const mainLength = this.style.panel ? hi - lo : Math.round(L.start + L.length) - contentStart;

        const [ax, ay, aw, ah] = geom.rect(monCross, mainStart, m.margin, mainLength, crossTotal);
        this._actor.set_position(ax, ay);
        this._actor.set_size(aw, ah);

        const [bx, by, bw, bh] = geom.rect(crossTotal, 0, 0, mainLength, m.thickness);
        this._background.set_position(bx, by);
        this._background.set_size(bw, bh);

        this._liquid?.update(bx, by, bw, bh, m.radius, this._stageOrigin());
        if (this.shelfActive) {
            const {slab, slant} = this._shelfShape(bh);
            this._blur.set_position(bx + slant, by + bh - slab);
            this._blur.set_size(Math.max(0, bw - 2 * slant), slab);
        } else {
            const inset = Math.ceil(m.radius * 0.3);
            this._blur.set_position(bx + inset, by + inset);
            this._blur.set_size(Math.max(0, bw - 2 * inset), Math.max(0, bh - 2 * inset));
        }

        this._itemsLayer.set_position(0, 0);
        this._itemsLayer.set_size(aw, ah);

        const offset = L.start - mainStart;
        L.contentOffset = offset;
        for (const p of L.placed) {
            if (!p.item)
                continue;
            const [x, y, w, h] = geom.rect(crossTotal, offset + p.pos, 0, p.size, crossTotal);
            const itemX = Math.round(x), itemY = Math.round(y);
            p.item.set_position(itemX, itemY);
            p.item.set_size(Math.max(0, Math.round(w)), Math.max(0, Math.round(h)));
            const center = offset + p.pos + p.size / 2 - (geom.vertical ? itemY : itemX);
            // Sub-pixel while zooming; on whole pixels at rest, where it is sharper.
            p.item.applyLayout(geom, center, crossTotal, p.scale, m, amount === 0);
        }

        this._lastLayout = L;

        if (this._tooltipItem)
            this._positionTooltip();
        this._hoverPopup?.reposition();

        if (amount === 0 && !this.dragging)
            this._updateIconGeometries();
    }

    /** Visual rect of an item's icon in outer (monitor-local) coordinates. */
    iconRectFor(item, layout = this._lastLayout) {
        const p = layout?.placed.find(e => e.item === item);
        if (!p)
            return null;
        const m = this.metrics;
        const s = m.iconSize * p.scale;
        const [x, y, w, h] = this.geom.rect(layout.crossTotal, p.pos + (p.size - s) / 2, m.pad, s, s);
        return [layout.ax + x, layout.ay + y, w, h];
    }

    /** Like iconRectFor(), but where the icon ends up once the zoom settles. */
    settledIconRect(item) {
        const amount = this.metrics.magEnabled ? this._magAmount.target : 0;
        return this.iconRectFor(item, this._layoutFor(amount, this._focus.target));
    }

    _updateIconGeometries() {
        const L = this._lastLayout;
        const m = this.metrics;
        const mon = this.monitor;
        const monCross = this.geom.vertical ? mon.width : mon.height;
        const rects = [];
        for (const p of L.placed) {
            if (!(p.item instanceof DockAppIcon) || p.item._vanishing)
                continue;
            const main = L.start + p.pos + (p.size - m.iconSize) / 2;
            const [x, y, w, h] = this.geom.rect(monCross, main, m.margin + m.pad, m.iconSize, m.iconSize);
            rects.push([p.item, Math.round(mon.x + x), Math.round(mon.y + y), Math.round(w), Math.round(h)]);
        }
        const key = rects.map(r => r.slice(1).join(',') + r[0].itemKey).join('|');
        if (key === this._iconGeometryKey)
            return;
        this._iconGeometryKey = key;
        for (const [item, x, y, width, height] of rects)
            item.setIconGeometry(new Mtk.Rectangle({x, y, width, height}));
    }

    /** Stage rectangle used by intellihide (unmagnified bar + edge margin). */
    getHideRect() {
        const L = this._lastLayout;
        if (!L)
            return null;
        const m = this.metrics;
        const mon = this.monitor;
        const monCross = this.geom.vertical ? mon.width : mon.height;
        const [lo, hi] = this.mainRange;
        const [start, length] = this.style.panel ? [lo, hi - lo] : [L.baseStart, L.baseLength];
        const [x, y, w, h] = this.geom.rect(monCross, start, 0, length, m.margin + m.thickness);
        return new Mtk.Rectangle({
            x: Math.round(mon.x + x), y: Math.round(mon.y + y),
            width: Math.round(w), height: Math.round(h),
        });
    }

    get dark() {
        return this._dark;
    }

    // ---- Which windows this dock shows -------------------------------------

    /** Whether this dock shows only some windows (its monitor or workspace). */
    get isolating() {
        return this._isolateMonitor || this._isolateWorkspace;
    }

    /** Whether a window counts on this dock. */
    windowFilter(window) {
        if (this._isolateMonitor && window.get_monitor() !== this.monitorIndex)
            return false;
        if (this._isolateWorkspace && !window.is_on_all_workspaces() &&
            window.get_workspace() !== global.workspace_manager.get_active_workspace())
            return false;
        return true;
    }

    /**
     * Whether this dock owns a window's minimize target. With a dock on
     * every monitor, the one on the window's monitor does.
     */
    ownsWindow(window) {
        return !this.multiMonitor || window.get_monitor() === this.monitorIndex;
    }

    /** Whether a running app has windows on this dock. */
    _showsRunningApp(app) {
        return !this.isolating || this._model.windowsFor(app).some(w => this.windowFilter(w));
    }

    _watchWorkspaces() {
        const manager = global.workspace_manager;
        for (const workspace of this._watchedWorkspaces ?? [])
            workspace.disconnectObject(this);
        this._watchedWorkspaces = [];
        if (!this._isolateWorkspace)
            return;
        for (let i = 0; i < manager.get_n_workspaces(); i++) {
            const workspace = manager.get_workspace_by_index(i);
            workspace.connectObject(
                'window-added', () => this._queueWindowsMoved(),
                'window-removed', () => this._queueWindowsMoved(),
                this);
            this._watchedWorkspaces.push(workspace);
        }
    }

    /** Windows changed monitor or workspace: refresh items and indicators. */
    _queueWindowsMoved() {
        if (this._windowsMovedId)
            return;
        const laters = global.compositor.get_laters();
        this._windowsMovedId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._windowsMovedId = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._rebuildItems(true);
            for (const item of this._items)
                item.refreshWindows?.();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** The accent color from GNOME Settings, as [r, g, b]. */
    get accentColor() {
        if (!this._accentColor) {
            // St resolves -st-accent-color; read it back from a styled actor.
            const probe = new St.Widget({style: 'color: -st-accent-color;'});
            this._outer.add_child(probe);
            const color = probe.get_theme_node().get_foreground_color();
            this._accentColor = [color.red, color.green, color.blue];
            probe.destroy();
        }
        return this._accentColor;
    }

    /** Main color of an icon, computed once per icon (see iconColor()). */
    iconColor(gicon) {
        if (!gicon)
            return null;
        const key = gicon.to_string();
        if (!this._iconColors.has(key))
            this._iconColors.set(key, iconColor(gicon));
        return this._iconColors.get(key);
    }

    get model() {
        return this._model;
    }

    // ---- Hover / magnification -------------------------------------------

    get hovered() {
        return this._actor.hover;
    }

    get requiresVisibility() {
        return this.dragging || this._menuOpenCount > 0 || this._popupOpen || !!this._hoverPopup?.isOpen;
    }

    /** Whether a menu or a click popup is open (or about to). */
    get menuOrOverlayOpen() {
        return this._menuOpenCount > 0 || this._menuPending || this._popupOpen;
    }

    // ---- Hover popup -------------------------------------------------------

    addHoverPopupActor(actor) {
        this._outer.add_child(actor);
    }

    onHoverPopupOpened() {
        this.hideTooltip();
        this._autohide?.update();
    }

    onHoverPopupClosed() {
        if (this._hoverFrozen) {
            this._hoverFrozen = false;
            this._onHoverChanged(this._thawMagnification());
        }
        this._autohide?.update();
    }

    closeHoverPopup() {
        this._hoverPopup?.close(true);
    }

    _onHoverChanged(hovered = this._actor.hover) {
        if (this._hoverFrozen) {
            if (!hovered)
                return;
            // Back on the dock from the hover popup: follow the pointer again.
            this._hoverFrozen = false;
            this._magFrozen = false;
        } else if (!hovered && this._hoverPopup?.isOpen && !this._magFrozen) {
            // Probably heading for the hover popup: hold the zoom so the
            // popup stays put. It closes on its own if the pointer goes elsewhere.
            this._hoverFrozen = true;
            this._magFrozen = this.metrics.magEnabled;
            this.hideTooltip();
            return;
        }
        // The popup's grab takes the hover away; the zoom stays until it closes.
        if (this._magFrozen)
            return;
        if (hovered) {
            const [x, y] = global.get_pointer();
            this._pointer = [x, y];
            if (this.metrics.magEnabled)
                this._aimFocus();
        }
        if (this.metrics.magEnabled) {
            const target = hovered && !this.dragging && !this._menuPending &&
                this._menuOpenCount === 0 && !this._popupOpen ? 1 : 0;
            this._easeMagnification(target);
        }
        if (!hovered)
            this.hideTooltip();
        this.queueRelayout();
        this._autohide?.onHoverChanged(hovered);
    }

    /** Sets where the zoom is heading; a no-op if it already is. */
    _easeMagnification(target) {
        if (target === this._magAmount.target)
            return;
        this._magAmount.target = target;
        this._startMotion();
    }

    _resetMagnification() {
        Object.assign(this._magAmount, {value: 0, velocity: 0, target: 0});
    }

    /** Makes the zoom follow the pointer (it starts there when at rest). */
    _aimFocus() {
        const main = this.geom.mainOf(...this._pointer);
        const focus = this._focus;
        focus.target = main;
        if (focus.value === null || this._magAmount.value === 0) {
            focus.value = main;
            focus.velocity = 0;
        }
        this._startMotion();
    }

    _readMotionSettings() {
        const s = this.settings;
        const rateFor = key => SETTLE_FACTOR * 1000 / s.get_int(key);
        const follow = s.get_int('magnification-follow-time');
        this._motionConfig = {
            inRate: rateFor('magnification-in-time'),
            outRate: rateFor('magnification-out-time'),
            followRate: follow > 0 ? SETTLE_FACTOR * 1000 / follow : 0,
            damping: 1 - MAX_DAMPING_LOSS * s.get_int('magnification-elasticity') / 100,
        };
    }

    /**
     * GNOME inhibits all animations in remote sessions to save bandwidth,
     * which St.Settings reports as disabled. The dock's animations are small
     * and part of how it works, so they follow the user's own preference
     * instead and are only skipped without hardware acceleration.
     */
    get canAnimate() {
        return this._interfaceSettings.get_boolean('enable-animations') &&
            global.backend.is_rendering_hardware_accelerated();
    }

    /** Like actor.ease(), honoring canAnimate. */
    ease(actor, params) {
        actor.ease({...params, animationRequired: this.canAnimate});
    }

    /** Like adjustment.ease(), honoring canAnimate. */
    easeValue(adjustment, target, params) {
        adjustment.ease(target, {...params, animationRequired: this.canAnimate});
    }

    _startMotion() {
        if (this._destroyed)
            return;
        if (!this._actor.mapped || !this.canAnimate) {
            this._settleMotion();
            this.queueRelayout();
        } else if (!this._motion.is_playing()) {
            this._motion.start();
        }
    }

    _settleMotion() {
        const zoom = this._magAmount, focus = this._focus;
        zoom.value = zoom.target;
        zoom.velocity = 0;
        focus.value = focus.target;
        focus.velocity = 0;
    }

    _stepMotion() {
        // Whole refresh intervals: evenly spaced steps look smoother than
        // following the small timing jitter of each frame.
        const [view] = this._actor.peek_stage_views();
        if (!view)
            return;
        const period = 1 / view.get_refresh_rate();
        const dt = Math.min(4, Math.max(1, Math.round(this._motion.get_delta() / 1000 / period))) * period;

        const zoom = this._magAmount, focus = this._focus;
        const {inRate, outRate, followRate, damping} = this._motionConfig;
        const zoomRate = zoom.target ? inRate : outRate;
        stepSpring(zoom, zoom.target, zoomRate, dt, damping);
        const zoomMax = damping < 1 ? MAX_ZOOM_OVERSHOOT : 1;
        if (zoom.value < 0 || zoom.value > zoomMax) {
            zoom.value = Math.max(0, Math.min(zoomMax, zoom.value));
            zoom.velocity = 0;
        }
        if (focus.value !== null) {
            if (followRate > 0) {
                stepSpring(focus, focus.target, followRate, dt);
            } else {
                focus.value = focus.target;
                focus.velocity = 0;
            }
        }

        const settled = Math.abs(zoom.value - zoom.target) < ZOOM_SETTLED &&
            Math.abs(zoom.velocity) < ZOOM_SETTLED * zoomRate &&
            (focus.value === null || (Math.abs(focus.value - focus.target) < FOCUS_SETTLED &&
             Math.abs(focus.velocity) <= FOCUS_SETTLED * followRate));
        if (settled) {
            this._settleMotion();
            this._motion.stop();
        }
        this._relayout();
    }

    // ---- Tooltip ---------------------------------------------------------

    onItemHover(item, hover) {
        this._hoverPopup?.onItemHover(item, hover);
        if (hover && !this.dragging && this._menuOpenCount === 0 && !this._popupOpen &&
            !this._hoverPopup?.isOpen && item.labelText) {
            this._tooltipItem = item;
            this._tooltip.text = item.labelText;
            this._tooltip.show();
            this._tooltip.remove_transition('opacity');
            this.ease(this._tooltip, {opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            this._positionTooltip();
        } else if (this._tooltipItem === item) {
            this.hideTooltip();
        }
    }

    _positionTooltip() {
        const rect = this.iconRectFor(this._tooltipItem);
        if (!rect)
            return;
        const [ix, iy, iw, ih] = rect;
        const [, tw] = this._tooltip.get_preferred_width(-1);
        const [, th] = this._tooltip.get_preferred_height(tw);
        let x, y;
        switch (this.geom.position) {
        case 'left':
            x = ix + iw + TOOLTIP_GAP;
            y = iy + ih / 2 - th / 2;
            break;
        case 'right':
            x = ix - tw - TOOLTIP_GAP;
            y = iy + ih / 2 - th / 2;
            break;
        default:
            x = ix + iw / 2 - tw / 2;
            y = iy - th - TOOLTIP_GAP;
        }
        const mon = this.monitor;
        x = Math.max(4, Math.min(x, mon.width - tw - 4));
        y = Math.max(4, Math.min(y, mon.height - th - 4));
        this._tooltip.set_position(Math.round(x), Math.round(y));
    }

    hideTooltip() {
        this._tooltipItem = null;
        this._tooltip.remove_transition('opacity');
        this.ease(this._tooltip, {
            opacity: 0,
            duration: 100,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => {
                if (!this._tooltipItem)
                    this._tooltip.hide();
            },
        });
    }

    // ---- Menus / popups --------------------------------------------------

    /** Collapses magnification right before a menu opens so it anchors to the bar. */
    prepareMenu() {
        this.closeHoverPopup();
        this._menuPending = true;
        this.hideTooltip();
        this._resetMagnification();
        this._relayout();
    }

    setMenuOpen(item, open) {
        this._menuOpenCount = Math.max(0, this._menuOpenCount + (open ? 1 : -1));
        if (!open)
            this._menuPending = false;
        if (open)
            this.hideTooltip();
        this._onHoverChanged();
    }

    setPopupOpen(open) {
        this._popupOpen = open;
        if (open)
            this.hideTooltip();
        else if (this._magFrozen)
            this._onHoverChanged(this._thawMagnification());
        else
            this._onHoverChanged();
        this._autohide?.update();
    }

    /**
     * Releases the zoom held by a popup. Hover is stale right after the grab
     * ends, so this checks the pointer position instead.
     *
     * @returns {boolean} whether the pointer is over the dock
     */
    _thawMagnification() {
        this._magFrozen = false;
        const [x, y] = global.get_pointer();
        const [ok, localX, localY] = this._actor.transform_stage_point(x, y);
        const over = ok && localX >= 0 && localY >= 0 &&
            localX < this._actor.width && localY < this._actor.height;
        return over;
    }

    // ---- Overlays (Downloads stack, window previews, App Exposé) ---------

    /**
     * Prepares the dock for an overlay, which anchors to settledIconRect().
     *
     * @param {object} [params]
     * @param {boolean} [params.keepMagnification] hold the current zoom while
     *   the overlay is open; otherwise collapse it
     */
    prepareOverlay({keepMagnification = false} = {}) {
        this.closeHoverPopup();
        this.hideTooltip();
        this._popupOpen = true;
        this._magFrozen = keepMagnification && this.metrics.magEnabled && this._actor.hover;
        this._easeMagnification(this._magFrozen ? 1 : 0);
        this._relayout();
    }

    /** Only one overlay at a time: opening one closes the previous. */
    registerOverlay(overlay) {
        if (this._overlay && this._overlay !== overlay)
            this._overlay.close();
        this._overlay = overlay;
    }

    unregisterOverlay(overlay) {
        if (this._overlay === overlay)
            this._overlay = null;
    }

    openWindowPreviews(item) {
        this.prepareOverlay({keepMagnification: true});
        new WindowPreviewsPopup(item);
    }

    openExpose(item) {
        this.prepareOverlay();
        new AppExpose(item);
    }

    // ---- Show / hide -----------------------------------------------------

    slideIn(animate = true) {
        if (this._shown)
            return;
        this._shown = true;
        this._actor.show();
        this._actor.remove_all_transitions();
        if (!animate) {
            this._actor.set({translation_x: 0, translation_y: 0, opacity: 255});
            return;
        }
        this.ease(this._actor, {
            translation_x: 0,
            translation_y: 0,
            opacity: 255,
            duration: SLIDE_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    slideOut(animate = true) {
        if (!this._shown)
            return;
        this._shown = false;
        this.hideTooltip();
        const m = this.metrics;
        const [tx, ty] = this.geom.outward(-(m.margin + m.thickness + 6));
        this._actor.remove_all_transitions();
        if (!animate) {
            this._actor.set({translation_x: tx, translation_y: ty, opacity: 0});
            this._actor.hide();
            return;
        }
        this.ease(this._actor, {
            translation_x: tx,
            translation_y: ty,
            opacity: 0,
            duration: SLIDE_TIME,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (!this._shown)
                    this._actor.hide();
            },
        });
    }

    // ---- Attention -------------------------------------------------------

    _onUrgent(window) {
        if (!window || window.has_focus())
            return;
        const app = Shell.WindowTracker.get_default().get_window_app(window);
        if (!app)
            return;
        if (!this.ownsWindow(window))
            return;
        const item = this._itemMap.get(`app:${this._model.resolve(app).get_id()}`);
        item?.bounce(3, () => window.has_focus());
    }

    // ---- Drag and drop ---------------------------------------------------

    onItemDragBegin(item) {
        this.closeHoverPopup();
        this.dragging = true;
        this._draggedItem = item;
        this.hideTooltip();
        this._resetMagnification();
        item.presence.remove_transition('value');
        this.easeValue(item.presence, 0, {duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD});

        if (item.app && this._model.isPinned(item.app) && !Main.overview.visible)
            this._addRemoveCatcher(item);
        this._autohide?.update();
    }

    onItemDragEnd(item) {
        if (!this.dragging)
            return;
        this.dragging = false;
        this._draggedItem = null;
        this._clearPlaceholder();
        this._removeCatcher();
        item.appear(true);
        this._iconGeometryKey = '';
        this.queueRelayout();
        this._autohide?.update();
    }

    _addRemoveCatcher(item) {
        const mon = this.monitor;
        const catcher = new St.Widget({
            reactive: true,
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
        });
        catcher._delegate = {
            handleDragOver: source => {
                if (source !== this._draggedItem)
                    return DND.DragMotionResult.NO_DROP;
                this._clearPlaceholder();
                return DND.DragMotionResult.MOVE_DROP;
            },
            acceptDrop: (source, actor) => {
                if (source !== item)
                    return false;
                this._poof(actor);
                AppFavorites.getAppFavorites().removeFavorite(item.app.get_id());
                return true;
            },
        };
        Main.layoutManager.uiGroup.insert_child_below(catcher, this._outer);
        this._catcher = catcher;
    }

    _removeCatcher() {
        this._catcher?.destroy();
        this._catcher = null;
    }

    _poof(dragActor) {
        if (!dragActor)
            return;
        const [x, y] = dragActor.get_transformed_position();
        const [w, h] = dragActor.get_transformed_size();
        const clone = new Clutter.Clone({source: dragActor, x, y, width: w, height: h, reactive: false});
        clone.set_pivot_point(0.5, 0.5);
        Main.uiGroup.add_child(clone);
        this.ease(clone, {
            scale_x: 1.8,
            scale_y: 1.8,
            opacity: 0,
            duration: 280,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => clone.destroy(),
        });
    }

    _onDragMotion(dragEvent) {
        if (this._placeholderIndex !== null &&
            (!dragEvent.targetActor || !this._actor.contains(dragEvent.targetActor))) 
            this._clearPlaceholder();
        
        return DND.DragMotionResult.CONTINUE;
    }

    _clearPlaceholder() {
        if (this._placeholderIndex === null)
            return;
        this._placeholderIndex = null;
        this._dropFavPos = null;
        this.queueRelayout();
    }

    _pinnedSlots() {
        // [itemsIndex, item] for pinned app icons, excluding the dragged one.
        const slots = [];
        this._items.forEach((item, idx) => {
            if (item instanceof DockAppIcon && item.itemKey.startsWith('app:') &&
                !item._vanishing && item !== this._draggedItem && this._model.isPinned(item.app))
                slots.push([idx, item]);
        });
        return slots;
    }

    // DnD target interface (this._actor._delegate === this)
    handleDragOver(source, actor, x, y) {
        const app = getAppFromSource(source);
        if (!app || app.is_window_backed() || !global.settings.is_writable('favorite-apps'))
            return DND.DragMotionResult.NO_DROP;
        if (!this._lastLayout)
            return DND.DragMotionResult.NO_DROP;

        const local = this.geom.vertical ? y : x;
        const slots = this._pinnedSlots();
        const slotItems = new Set(slots.map(s => s[1]));

        // Walk the layout ignoring the placeholder gap to avoid flicker.
        // Items start this far into the actor in a centered panel; a floating
        // dock only differs by sub-pixel rounding.
        let cursor = Math.round(this._lastLayout.contentOffset ?? 0) + this.metrics.endPad;
        let favPos = 0;
        for (const p of this._lastLayout.placed) {
            if (!p.item)
                continue;
            if (slotItems.has(p.item) && cursor + p.size / 2 < local)
                favPos++;
            cursor += p.size;
        }

        let index;
        if (favPos < slots.length) 
            index = slots[favPos][0];
        else if (slots.length) 
            index = slots[slots.length - 1][0] + 1;
        else 
            index = this._items.findIndex(it => it instanceof DockAppsButton) + 1;
        

        if (index !== this._placeholderIndex) {
            this._placeholderIndex = index;
            this.queueRelayout();
        }
        this._dropFavPos = favPos;
        return DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source) {
        const app = getAppFromSource(source);
        if (!app || app.is_window_backed() || !global.settings.is_writable('favorite-apps'))
            return false;
        const favPos = this._dropFavPos ?? 0;
        this._clearPlaceholder();

        const id = app.get_id();
        const favorites = AppFavorites.getAppFavorites();
        const isFavorite = favorites.isFavorite(id);
        // Change favorites after the drop finishes, like the GNOME Dash does.
        const laters = global.compositor.get_laters();
        if (this._dropLaterId)
            laters.remove(this._dropLaterId);
        this._dropLaterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._dropLaterId = 0;
            if (isFavorite)
                favorites.moveFavoriteToPos(id, favPos);
            else
                favorites.addFavoriteAtPos(id, favPos);
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    // ---- Teardown --------------------------------------------------------

    destroy() {
        this._destroyed = true;
        this._motion.stop();
        const laters = global.compositor.get_laters();
        for (const id of [this._relayoutId, this._dropLaterId, this._windowsMovedId]) {
            if (id)
                laters.remove(id);
        }
        this._relayoutId = this._dropLaterId = this._windowsMovedId = 0;
        global.workspace_manager.disconnectObject(this);
        for (const workspace of this._watchedWorkspaces ?? [])
            workspace.disconnectObject(this);
        this._watchedWorkspaces = [];
        DND.removeDragMonitor(this._dragMonitor);
        Main.layoutManager.panelBox.disconnectObject(this);
        this._hoverPopup.destroy();
        this._hoverPopup = null;
        this.peek.destroy();
        this._liquid?.destroy();
        this._liquid = null;
        this._autohide?.destroy();
        this._autohide = null;
        this.settings.disconnectObject(this);
        this._model.disconnectObject(this);
        global.display.disconnectObject(this);
        this._removeCatcher();
        this._overlay?.destroyNow();
        this._overlay = null;

        const items = this._items;
        this._items = [];
        this._itemMap.clear();
        for (const item of items)
            item.destroy();

        this._struts?.destroy();
        this._struts = null;
        this._outer.destroy();
    }
}
