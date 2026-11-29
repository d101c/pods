// SPDX-License-Identifier: GPL-2.0-or-later
// AirPods Settings. Two pages:
// - General: the settings that live on the AirPods (press and hold, ear
//   detection, name), read from and written to the engine; the one of the
//   extension itself (the case card), in GSettings; and the engine's version.
// - Spatial Audio (spatialPage.js).
//
// When the engine is not installed, each page says so and shows the command
// that installs it, to select and copy. Nothing is run from here.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {Engine, ENGINE_INSTALL_COMMAND, errorMessage} from './engine.js';
import {batterySummary, fmt, noiseLabel, setGettext, shortModelName} from './model.js';
import {SpatialPage} from './spatialPage.js';

// The stem cycles through at least two modes.
const MIN_PRESS_HOLD_MODES = 2;

export default class PodsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        setGettext(_);
        const display = Gdk.Display.get_default();
        if (display)
            Gtk.IconTheme.get_for_display(display).add_search_path(this.dir.get_child('icons').get_path());

        window.title = _('AirPods Settings');
        window.set_default_size(680, 760);
        window.search_enabled = false;

        const pages = [];
        let spatial = null;
        const engine = new Engine({
            onChanged: () => pages.forEach(page => page.sync()),
            onHeadPose: (yaw, pitch) => spatial?.headPose(yaw, pitch),
        });

        const general = new GeneralPage(window, this.getSettings(), engine);
        spatial = new SpatialPage(window, engine, new Placeholder());
        pages.push(general, spatial);
        window.add(general);
        window.add(spatial);
        engine.start();
        pages.forEach(page => page.sync());

        window.connect('close-request', () => {
            pages.forEach(page => page.stop());
            engine.stop();
            return false;
        });
    }
}

// What a page shows instead of its settings: no engine (with the command
// that installs it), engine not running, or no AirPods.
const Placeholder = GObject.registerClass(
class PodsPlaceholder extends Adw.PreferencesGroup {
    constructor() {
        super();
        this._status = new Adw.StatusPage({
            icon_name: 'pods-earbuds-symbolic',
            vexpand: true,
        });
        this._command = new Gtk.Label({
            label: ENGINE_INSTALL_COMMAND,
            selectable: true,
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
            xalign: 0,
            css_classes: ['monospace'],
        });
        this._status.child = this._command;
        this.add(this._status);
    }

    sync(engine) {
        this._command.visible = engine.missing;
        if (engine.missing) {
            this._status.title = _('The AirPods Engine Is Not Installed');
            this._status.description = _('Pods talks to your AirPods through the pods engine, a small background service that is not part of this extension. To install it in your home folder, without an administrator password, run this command in a terminal:');
        } else if (engine.present) {
            this._status.title = _('No AirPods Connected');
            this._status.description = _('Connect your AirPods in the Bluetooth settings.');
        } else {
            this._status.title = _('AirPods Engine Not Running');
            this._status.description = _('The pods engine talks to your AirPods. It starts with your session; if it does not, see its log with “journalctl --user -u pods-engine”.');
        }
    }
});

const GeneralPage = GObject.registerClass(
class PodsGeneralPage extends Adw.PreferencesPage {
    constructor(window, settings, engine) {
        super({
            title: _('General'),
            icon_name: 'pods-earbuds-symbolic',
            name: 'general',
        });
        this._window = window;
        this._settings = settings;
        this._engine = engine;
        this._syncing = false;
        this._modesKey = '';
        this._checks = new Map();

        this._placeholder = new Placeholder();
        this.add(this._placeholder);
        this._buildHeader();
        this._buildPressHold();
        this._buildEarDetection();
        this._buildDevice();
        this._buildDesktop();
        this._buildEngine();
    }

    stop() {
        this._engine = null;
    }

    _buildHeader() {
        this._header = new Adw.PreferencesGroup();
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            halign: Gtk.Align.CENTER,
            margin_bottom: 6,
        });
        box.append(new Gtk.Image({
            icon_name: 'pods-earbuds-symbolic',
            pixel_size: 64,
            margin_bottom: 6,
            css_classes: ['dim-label'],
        }));
        this._title = new Gtk.Label({css_classes: ['title-1'], wrap: true, justify: Gtk.Justification.CENTER});
        box.append(this._title);
        this._subtitle = new Gtk.Label({css_classes: ['dim-label']});
        box.append(this._subtitle);
        this._levels = new Gtk.Label({css_classes: ['heading', 'numeric'], margin_top: 4});
        box.append(this._levels);
        this._header.add(box);
        this.add(this._header);
    }

    _buildPressHold() {
        this._pressHold = new Adw.PreferencesGroup({
            title: _('Press and Hold'),
            description: _('Press and hold the stem of either AirPod to switch between the modes you choose. Pick at least two. Clicking the Quick Settings tile does the same.'),
        });
        this.add(this._pressHold);
    }

    _buildEarDetection() {
        this._ear = new Adw.PreferencesGroup({title: _('Ear Detection')});
        this._earRow = new Adw.SwitchRow({
            title: _('Automatic Ear Detection'),
            subtitle: _('Plays sound only when AirPods are in your ears'),
        });
        this._pauseRow = new Adw.SwitchRow({
            title: _('Pause When Removed'),
            subtitle: _('Pauses music and videos when you take one out'),
        });
        this._resumeRow = new Adw.SwitchRow({
            title: _('Resume When Put Back'),
            subtitle: _('Within a minute of taking them out'),
        });
        const bind = (row, set) => row.connect('notify::active', () => {
            if (!this._syncing)
                this._run(set(row.active));
        });
        bind(this._earRow, on => this._engine.setEarDetection(on));
        bind(this._pauseRow, on => this._engine.setPauseOnRemove(on));
        bind(this._resumeRow, on => this._engine.setResumeOnReturn(on));
        this._ear.add(this._earRow);
        this._ear.add(this._pauseRow);
        this._ear.add(this._resumeRow);
        this.add(this._ear);
    }

    _buildDevice() {
        this._deviceGroup = new Adw.PreferencesGroup({title: _('Device')});
        this._nameRow = new Adw.EntryRow({
            title: _('Name'),
            show_apply_button: true,
        });
        this._nameRow.connect('apply', () => {
            const name = this._nameRow.text.trim();
            if (name)
                this._run(this._engine.rename(name));
        });
        this._deviceGroup.add(this._nameRow);
        this.add(this._deviceGroup);
    }

    // Settings of this computer, not of the AirPods: shown even without them.
    _buildDesktop() {
        const group = new Adw.PreferencesGroup({title: _('Desktop')});
        const row = new Adw.SwitchRow({
            title: _('Show Card When Case Opens'),
            subtitle: _('Shows the batteries, or a Connect button, when you open the case nearby'),
        });
        this._settings.bind('show-case-card', row, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
        this.add(group);
    }

    // The engine itself, while it runs: its version.
    _buildEngine() {
        this._engineGroup = new Adw.PreferencesGroup({title: _('Engine')});
        this._engineRow = new Adw.ActionRow({title: _('AirPods Engine')});
        this._engineGroup.add(this._engineRow);
        this.add(this._engineGroup);
    }

    sync() {
        const engine = this._engine;
        if (!engine)
            return;
        const device = engine.device;
        const connected = engine.present && device?.connected;
        this._placeholder.sync(engine);
        this._placeholder.visible = !connected;
        for (const group of [this._header, this._pressHold, this._ear, this._deviceGroup])
            group.visible = !!connected;
        this._engineGroup.visible = engine.present;
        this._engineRow.subtitle = engine.version ? fmt(_('Version %s · Running'), engine.version) : _('Running');
        if (!connected)
            return;

        this._syncing = true;
        const caps = device.capabilities;
        const model = shortModelName(device);
        this._title.label = device.name || model;
        this._subtitle.label = `${device.modelName || model} · ${_('Connected')}`;
        this._levels.label = batterySummary(device);

        this._syncPressHold(device);
        this._pressHold.visible = caps.includes('pressHold') && device.noiseModes.length >= MIN_PRESS_HOLD_MODES;

        this._earRow.visible = caps.includes('earDetection');
        this._earRow.active = device.earDetection;
        this._pauseRow.active = device.pauseOnRemove;
        this._resumeRow.active = device.resumeOnReturn;
        const followsEars = device.earDetection || !caps.includes('earDetection');
        this._pauseRow.sensitive = followsEars;
        this._resumeRow.sensitive = followsEars;

        this._deviceGroup.visible = caps.includes('rename');
        if (!this._nameRow.has_focus && this._nameRow.text !== device.name)
            this._nameRow.text = device.name;
        this._syncing = false;
    }

    _syncPressHold(device) {
        const key = device.noiseModes.join(',');
        if (key !== this._modesKey) {
            this._modesKey = key;
            for (const row of this._checks.values())
                this._pressHold.remove(row);
            this._checks.clear();
            for (const mode of device.noiseModes) {
                const check = new Gtk.CheckButton({valign: Gtk.Align.CENTER});
                const row = new Adw.ActionRow({title: noiseLabel(mode), activatable_widget: check});
                row.add_prefix(check);
                row.check = check;
                check.connect('toggled', () => {
                    if (!this._syncing)
                        this._pressHoldChanged();
                });
                this._pressHold.add(row);
                this._checks.set(mode, row);
            }
        }
        const chosen = new Set(device.pressHoldModes);
        for (const [mode, row] of this._checks)
            row.check.active = chosen.has(mode);
        this._lockLastModes();
    }

    // With only two modes left, those two cannot be unticked.
    _lockLastModes() {
        const ticked = [...this._checks.values()].filter(row => row.check.active);
        for (const row of this._checks.values())
            row.check.sensitive = !(row.check.active && ticked.length <= MIN_PRESS_HOLD_MODES);
    }

    _pressHoldChanged() {
        const modes = [...this._checks].filter(([, row]) => row.check.active).map(([mode]) => mode);
        this._lockLastModes();
        if (modes.length >= MIN_PRESS_HOLD_MODES)
            this._run(this._engine.setPressHoldModes(modes));
    }

    _run(promise) {
        promise.catch(e => {
            this._window.add_toast(new Adw.Toast({
                title: _('The AirPods did not take the change: %s').replace('%s', errorMessage(e)),
            }));
            this.sync();
        });
    }
});
