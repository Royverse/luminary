/**
 * js/systems/InputManager.js — Keyboard, mouse (pointer lock) and touch.
 *
 * @ai-context
 *   WRITES : state.input.{forward,right,up,jump,boost,brake}; state.currentYaw/currentPitch;
 *            state.pointerLocked; state.showWings; state.freeLook; state.showHelp.
 *   NOTE   : attachRenderer(canvas) must be called once the canvas exists.
 */
import { clamp, wrapAngle } from '../core/math.js';

const PITCH_LIMIT = Math.PI / 2.05;
const MOUSE_SENS = 0.0065;
const TOUCH_SENS = 0.007;
const GYRO_YAW = 1.4, GYRO_PITCH = 1;   // how far the view turns for each radian of tilt
const GYRO_SMOOTH = 0.12;                     // seconds
const GYRO_JUMP = 0.6;                        // radians between two readings: the sensor flipped, not the hand

// Opposite keys share an axis; the one pressed last wins, and letting go of it falls back to the other
const KEY_AXES = {
    forward: { KeyW: 1, ArrowUp: 1, KeyS: -1, ArrowDown: -1 },
    right:   { KeyD: 1, ArrowRight: 1, KeyA: -1, ArrowLeft: -1 },
    up:      { Space: 1, ShiftLeft: -1, ShiftRight: -1 },
};

export class InputManager {
    constructor(state) {
        this.state = state;
        this._held = new Set();   // movement keys that are down, oldest first
        this._bindKeyboard();
        this._bindMouse();
        this._bindTouch();
    }

    attachRenderer(canvas) {
        canvas.addEventListener('click', () => {
            if (this.state.pointerLocked || matchMedia('(pointer: coarse)').matches) return;
            try { canvas.requestPointerLock()?.catch?.(() => {}); } catch { /* unsupported */ }
        });
        document.addEventListener('pointerlockchange', () => {
            this.state.pointerLocked = !!document.pointerLockElement;
            if (!this.state.pointerLocked) this.state.input.boost = false;
        });
    }

    _look(dx, dy, sens) {
        const s = this.state;
        s.currentYaw -= dx * sens;
        s.currentPitch = clamp(s.currentPitch - dy * sens, -PITCH_LIMIT, PITCH_LIMIT);
    }

    _release() {
        this._held.clear();
        Object.assign(this.state.input, { forward: 0, right: 0, up: 0, boost: false, brake: false });
        this.state.freeLook = false;
    }

    // ── Keyboard ──────────────────────────────────────────────────────
    _bindKeyboard() {
        const inp = this.state.input;
        const typing = e => e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
        const move = (code, down) => {
            for (const [axis, keys] of Object.entries(KEY_AXES)) {
                if (!(code in keys)) continue;
                if (down) this._held.add(code); else this._held.delete(code);
                inp[axis] = [...this._held].reduce((v, k) => keys[k] ?? v, 0);
            }
        };
        addEventListener('keydown', e => {
            if (typing(e)) return;
            move(e.code, true);
            switch (e.code) {
                case 'Space':                   if (!e.repeat) inp.jump = true; e.preventDefault(); break;
                case 'KeyC':                    inp.brake = true; break;
                case 'KeyT': if (!e.repeat) this.state.showWings = !this.state.showWings; break;
                case 'KeyH': if (!e.repeat) this.state.showHelp = !this.state.showHelp; break;
                case 'AltLeft': case 'AltRight': this.state.freeLook = true; e.preventDefault(); break;
            }
        });
        addEventListener('keyup', e => {
            if (this._held.has(e.code)) move(e.code, false);
            switch (e.code) {
                case 'KeyC': inp.brake = false; break;
                case 'AltLeft': case 'AltRight': this.state.freeLook = false; e.preventDefault(); break;
            }
        });
        // Keys held while the window loses focus would otherwise stay stuck
        addEventListener('blur', () => this._release());
    }

    // ── Mouse ─────────────────────────────────────────────────────────
    _bindMouse() {
        // Boost only once the pointer is captured, so the capture click doesn't fire it
        addEventListener('mousedown', e => { if (e.button === 0 && this.state.pointerLocked) this.state.input.boost = true; });
        addEventListener('mouseup',   e => { if (e.button === 0) this.state.input.boost = false; });
        addEventListener('mousemove', e => { if (this.state.pointerLocked) this._look(e.movementX, e.movementY, MOUSE_SENS); });
    }

    // ── Touch: joystick (left), swipe-look (right), buttons, optional gyro ──
    _bindTouch() {
        const $ = id => document.getElementById(id);
        const s = this.state, inp = s.input;
        const zone = $('joystick-zone'), knob = $('joystick-knob');
        if (!zone) return;

        const JOY_R = 65, JOY_DEAD = 14;
        let joyId = null;
        const joyMove = t => {
            const r = zone.getBoundingClientRect();
            let dx = t.clientX - (r.left + r.width / 2), dy = t.clientY - (r.top + r.height / 2);
            const d = Math.hypot(dx, dy);
            if (d < JOY_DEAD) { dx = 0; dy = 0; }
            else if (d > JOY_R) { dx *= JOY_R / d; dy *= JOY_R / d; }
            knob.style.transform = `translate(${dx}px, ${dy}px)`;
            inp.right = dx / JOY_R;
            inp.forward = -dy / JOY_R;
        };
        const findTouch = (e, id) => Array.from(e.changedTouches).find(t => t.identifier === id);
        zone.addEventListener('touchstart', e => {
            e.preventDefault();
            if (joyId !== null) return;
            joyId = e.changedTouches[0].identifier;
            joyMove(e.changedTouches[0]);
        }, { passive: false });
        zone.addEventListener('touchmove', e => {
            e.preventDefault();
            const t = findTouch(e, joyId);
            if (t) joyMove(t);
        }, { passive: false });
        const joyEnd = e => {
            if (!findTouch(e, joyId)) return;
            joyId = null;
            knob.style.transform = '';
            inp.right = inp.forward = 0;
        };
        zone.addEventListener('touchend', joyEnd);
        zone.addEventListener('touchcancel', joyEnd);

        const hold = (id, down, up) => {
            const el = $(id);
            if (!el) return;
            el.addEventListener('touchstart', e => { e.preventDefault(); down(); }, { passive: false });
            el.addEventListener('touchend', e => { e.preventDefault(); up(); }, { passive: false });
            el.addEventListener('touchcancel', e => { e.preventDefault(); up(); }, { passive: false });
        };
        hold('up-btn',    () => { inp.up = 1; inp.jump = true; }, () => { inp.up = 0; });
        hold('down-btn',  () => { inp.up = -1; },       () => { inp.up = 0; });
        hold('boost-btn', () => { inp.boost = true; },  () => { inp.boost = false; });
        hold('brake-btn', () => { inp.brake = true; },  () => { inp.brake = false; });
        hold('wings-mob-btn', () => { s.showWings = !s.showWings; }, () => {});

        // Swipe-look on the right side of the screen
        let lookId = null, lastX = 0, lastY = 0;
        addEventListener('touchstart', e => {
            for (const t of e.changedTouches) {
                if (lookId === null && t.clientX > innerWidth * 0.45 && !e.target.closest?.('button, #joystick-zone')) {
                    lookId = t.identifier; lastX = t.clientX; lastY = t.clientY;
                }
            }
        }, { passive: true });
        addEventListener('touchmove', e => {
            const t = findTouch(e, lookId);
            if (!t) return;
            this._look(t.clientX - lastX, t.clientY - lastY, TOUCH_SENS);
            lastX = t.clientX; lastY = t.clientY;
        }, { passive: true });
        const lookEnd = e => { if (findTouch(e, lookId)) lookId = null; };
        addEventListener('touchend', lookEnd);
        addEventListener('touchcancel', lookEnd);

        // Gyro steering (tilt the phone). It adds the change in tilt to the current heading, so
        // turning it on never moves the view, and a swipe still works for bigger turns.
        const gyroBtn = $('gyro-btn');
        let last = null;
        const onTilt = e => {
            if (!this._gyro || e.gamma == null || e.beta == null) return;
            const angle = screen.orientation?.angle ?? 0;
            const [turn, tip] = angle === 90 ? [e.beta, -e.gamma] : angle === 270 ? [-e.beta, e.gamma] : [e.gamma, e.beta];
            const yaw = turn * Math.PI / 180, pitch = tip * Math.PI / 180;
            if (!last || last.angle !== angle ||
                Math.abs(wrapAngle(yaw - last.rawYaw)) > GYRO_JUMP || Math.abs(wrapAngle(pitch - last.rawPitch)) > GYRO_JUMP) {
                last = { angle, t: e.timeStamp, rawYaw: yaw, rawPitch: pitch, yaw, pitch };
                return;
            }
            const k = 1 - Math.exp(-Math.max(0, e.timeStamp - last.t) / 1000 / GYRO_SMOOTH);
            const dYaw = wrapAngle(yaw - last.yaw) * k, dPitch = wrapAngle(pitch - last.pitch) * k;
            Object.assign(last, { t: e.timeStamp, rawYaw: yaw, rawPitch: pitch, yaw: last.yaw + dYaw, pitch: last.pitch + dPitch });
            s.currentYaw -= dYaw * GYRO_YAW;
            s.currentPitch = clamp(s.currentPitch + dPitch * GYRO_PITCH, -PITCH_LIMIT, PITCH_LIMIT);
        };
        // A click, not touchstart: browsers only show the motion permission prompt for a finished tap
        gyroBtn?.addEventListener('click', async () => {
            if (this._gyro) {
                this._gyro = false;
                gyroBtn.className = 'mob-btn gyro-off';
                gyroBtn.textContent = 'GYRO';
                return;
            }
            try {
                if (typeof DeviceOrientationEvent?.requestPermission === 'function' &&
                    await DeviceOrientationEvent.requestPermission() !== 'granted') throw new Error('denied');
            } catch {
                gyroBtn.textContent = 'NO GYRO';
                return;
            }
            addEventListener('deviceorientation', onTilt, true);
            this._gyro = true;
            last = null;
            gyroBtn.className = 'mob-btn gyro-on';
            gyroBtn.textContent = 'GYRO ✓';
        });
    }
}
