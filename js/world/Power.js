/**
 * js/world/Power.js — Which parts of the city have their lights on.
 *
 * The city starts at dusk with its power out: a few windows, no street lights,
 * almost no traffic. Each chain of rings you fly sends power out from its last
 * ring as a wave; windows, shopfronts, street lamps and traffic come on as the
 * front passes. Every shader that cares (towers, ground, traffic) shares the
 * same uniforms and the same GLSL function, so they all agree on where the
 * front is.
 *
 * @ai-context
 *   API     : light(x, z, radius, delay?) → starts a wave; finale(x, z) lights everything.
 *             uniforms (shared objects, assign them into a shader's uniforms).
 *             GLSL (declares uPower/uPowerTime and `float cityPower(vec2 xz)`).
 *             update(dt) advances uPowerTime.
 */
import * as THREE from 'three';

export const MAX_WAVES = 12;
export const WAVE_SPEED = 260;          // metres per second

export const POWER_GLSL = /* glsl */`
uniform vec4 uPower[${MAX_WAVES}];      // x, z, start time, radius
uniform float uPowerTime;
uniform int uPowerCount;                // waves started so far; the rest are skipped
float cityPower(vec2 xz) {
    float p = 0.0;
    for (int i = 0; i < ${MAX_WAVES}; i++) {
        if (i >= uPowerCount || p >= 1.0) break;
        vec4 w = uPower[i];
        float reach = min((uPowerTime - w.z) * ${WAVE_SPEED.toFixed(1)}, w.w);
        p = max(p, 1.0 - smoothstep(reach - 90.0, reach, distance(xz, w.xy)));
    }
    return p;
}`;

export class Power {
    constructor() {
        this.uniforms = {
            uPower: { value: Array.from({ length: MAX_WAVES }, () => new THREE.Vector4(0, 0, 1e9, 0)) },
            uPowerTime: { value: 0 },
            uPowerCount: { value: 0 },
        };
        this.count = 0;
    }

    get time() { return this.uniforms.uPowerTime.value; }

    light(x, z, radius, delay = 0) {
        const slot = this.uniforms.uPower.value[Math.min(this.count++, MAX_WAVES - 1)];
        slot.set(x, z, this.time + delay, radius);
        this.uniforms.uPowerCount.value = Math.min(this.count, MAX_WAVES);
    }

    /** The whole city, from one point. */
    finale(x, z) { this.light(x, z, 12000, 0.4); }

    /** How lit a point is (CPU copy of cityPower, for sound and the HUD). */
    at(x, z) {
        let p = 0;
        for (const w of this.uniforms.uPower.value) {
            const reach = Math.min((this.time - w.z) * WAVE_SPEED, w.w);
            const d = Math.hypot(x - w.x, z - w.y);
            p = Math.max(p, 1 - THREE.MathUtils.smoothstep(d, reach - 90, reach));
        }
        return p;
    }

    update(dt) { this.uniforms.uPowerTime.value += dt; }
}
