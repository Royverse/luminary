/**
 * js/world/CityGenerator.js — Instanced city on a real street grid.
 *
 * Layout: a 480 m pattern of six 50 m blocks separated by 24 m streets and a
 * 60 m avenue. Avenues run through x = 480k and z = 480k, so the spawn point
 * (origin) is an avenue intersection, kept open as a plaza. Towers are tallest
 * around the plaza and fall off toward the edge of the city.
 *
 * Windows are mapped in world space (4 m floors, 4 m bays) so every tower gets
 * correctly sized floors instead of one texture stretched over its whole face.
 *
 * @ai-context
 *   WRITES    : state.spatialGrid — Map<"bx,bz", AABB[]> (AABB: cx,cz,minX,maxX,minZ,maxZ,maxY).
 *   READS     : state.random (seeded, so every peer builds the same city), state.bucketSize.
 *   EXPORTS   : CITY (layout constants, used by Environment + Collectibles).
 */
import * as THREE from 'three';
import { POWER_GLSL } from './Power.js';

export const CITY = {
    PERIOD: 480,                                   // metres per repeat of the street pattern
    BLOCK_CENTERS: [55, 129, 203, 277, 351, 425],  // block centres within one period
    BLOCK: 50,
    AVENUE_HALF: 30,
    EXTENT: 3300,                                  // city half-size
    PLAZA: 160,                                    // open radius around the spawn point
};

/** Every block centre along one axis. */
export function blockCenters() {
    const out = [];
    for (let k = -8; k <= 8; k++) {
        for (const c of CITY.BLOCK_CENTERS) {
            const v = k * CITY.PERIOD + c;
            if (Math.abs(v) < CITY.EXTENT) out.push(v);
        }
    }
    return out.sort((a, b) => a - b);
}

export class CityGenerator {
    constructor(scene, state, power) {
        this.scene = scene;
        this.state = state;
        this.power = power;
        this._build();
    }

    _addToGrid(b) {
        const bs = this.state.bucketSize;
        const key = `${Math.floor(b.cx / bs)},${Math.floor(b.cz / bs)}`;
        if (!this.state.spatialGrid.has(key)) this.state.spatialGrid.set(key, []);
        this.state.spatialGrid.get(key).push(b);
    }

    _material() {
        const mat = new THREE.MeshStandardMaterial({
            color: 0xffffff, roughness: 0.75, metalness: 0.2, emissive: 0xffffff, emissiveIntensity: 1, envMapIntensity: 0.6,
        });
        const power = this.power;
        // Windows are drawn in the shader, in world space: 3.5 m bays, 4 m floors.
        // Dark panes are glass (they reflect the dusk sky); lit ones come on as the
        // power wave passes, each at its own moment. Far away, where a window is
        // smaller than a pixel, the pattern fades to its average so it never shimmers.
        mat.onBeforeCompile = shader => {
            Object.assign(shader.uniforms, power.uniforms);
            const decl = 'varying vec3 vCityPos;\nvarying vec3 vCityNormal;\nflat varying float vCitySeed;\nflat varying float vCityH;';
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', `#include <common>\n${decl}`)
                .replace('#include <begin_vertex>', `#include <begin_vertex>
                    vCityPos = (modelMatrix * instanceMatrix * vec4(position, 1.0)).xyz;
                    vCityNormal = normal;
                    vCityH = instanceMatrix[1][1];
                    vCitySeed = fract(sin(dot(floor(instanceMatrix[3].xz), vec2(12.9898, 78.233))) * 43758.5453);`);
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${decl}\n${POWER_GLSL}
                    float cityHash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }`)
                .replace('#include <color_fragment>', `#include <color_fragment>
                    float wallMask = 1.0 - step(0.5, abs(vCityNormal.y));
                    vec2 face = abs(vCityNormal.x) > 0.5 ? vCityPos.zy : vCityPos.xy;
                    vec2 cell = face / vec2(3.5, 4.0);
                    vec2 wid = floor(cell), wf = fract(cell);
                    vec2 fw = fwidth(cell);
                    float far = clamp(max(fw.x, fw.y) * 2.2 - 0.3, 0.0, 1.0);
                    vec2 aa = fw * 0.75 + 1e-4;
                    vec2 lo = vec2(0.18, 0.24), hi = vec2(0.82, 0.84);
                    vec2 inW = smoothstep(lo - aa, lo + aa, wf) * (1.0 - smoothstep(hi - aa, hi + aa, wf));
                    float pane = mix(inW.x * inW.y, 0.55, far) * wallMask * step(6.0, vCityPos.y);
                    float h1 = cityHash(wid + floor(vCitySeed * 997.0));
                    float h2 = cityHash(wid.yx + 0.5 + floor(vCitySeed * 313.0));
                    float floorH = cityHash(vec2(wid.y, floor(vCitySeed * 531.0)));
                    float pw = cityPower(vCityPos.xz);
                    float occupancy = mix(0.3, 0.75, step(0.82, floorH)) * step(0.15, floorH);
                    float always = step(h1, 0.045);
                    float powered = step(h1, occupancy) * step(h2 * 0.92 + 0.04, pw);
                    vec3 warm = mix(vec3(1.0, 0.48, 0.18), vec3(1.0, 0.74, 0.46), h2);
                    vec3 litCol = mix(warm, vec3(0.72, 0.84, 1.0), step(0.86, fract(h1 * 7.3)));
                    float bright = 0.5 + 1.1 * fract(h1 * 13.7);
                    vec3 nearGlow = powered * litCol * bright + always * (1.0 - powered) * vec3(0.08, 0.12, 0.26);
                    vec3 farGlow = vec3(1.0, 0.6, 0.3) * (0.32 * pw) + vec3(0.12, 0.18, 0.36) * 0.04;
                    vec3 cityGlow = pane * mix(nearGlow, farGlow, far) * 1.25;
                    float litAmt = mix(max(powered, always), 0.05 + 0.35 * pw, far);
                    // Shopfronts along the street, in bays
                    float shop = wallMask * step(0.8, vCityPos.y) * (1.0 - smoothstep(4.6, 5.4, vCityPos.y)) * mix(inW.x, 0.7, far);
                    cityGlow += shop * pw * mix(vec3(1.0, 0.7, 0.4), vec3(0.6, 0.9, 1.0), step(0.75, h2)) * (0.6 + h1) * 1.0;
                    // A thin crown of light on the tall towers once they have power
                    float crown = wallMask * step(150.0, vCityH) * smoothstep(vCityH - 2.6, vCityH - 2.0, vCityPos.y) * (1.0 - smoothstep(vCityH - 1.0, vCityH - 0.5, vCityPos.y));
                    cityGlow += crown * pw * vec3(0.85, 0.93, 1.0) * 2.0;
                    float glass = pane * (1.0 - litAmt);
                    diffuseColor.rgb *= mix(0.32, 1.0, smoothstep(0.0, 110.0, vCityPos.y));
                    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.1, 0.12, 0.16), glass);`)
                .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
                    roughnessFactor = mix(roughnessFactor, 0.06, glass);
                    metalnessFactor = mix(metalnessFactor, 1.0, glass);`)
                .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
                    totalEmissiveRadiance = cityGlow;`);
        };
        return mat;
    }

    /** Red aviation lights on the tall towers. They run on their own power. */
    _beacons(tops) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(tops.flatMap(t => [t.x, t.y, t.z]), 3));
        geo.setAttribute('phase', new THREE.Float32BufferAttribute(tops.map(() => Math.random() * 6.28), 1));
        this.beaconMat = new THREE.ShaderMaterial({
            uniforms: { uTime: { value: 0 }, uScale: { value: 400 } },
            vertexShader: /* glsl */`
                attribute float phase; uniform float uTime; uniform float uScale; varying float vA;
                void main() {
                    vec4 mv = modelViewMatrix * vec4(position, 1.0);
                    float blink = pow(0.5 + 0.5 * sin(uTime * 2.4 + phase), 10.0);
                    gl_PointSize = max(2.0, 5.0 * uScale / -mv.z);
                    vA = 0.25 + 0.75 * blink;
                    gl_Position = projectionMatrix * mv;
                }`,
            fragmentShader: /* glsl */`
                varying float vA;
                void main() {
                    float d = length(gl_PointCoord - 0.5) * 2.0;
                    gl_FragColor = vec4(vec3(1.0, 0.16, 0.1) * 3.0 * vA, 1.0) * (1.0 - smoothstep(0.2, 1.0, d));
                }`,
            transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        });
        const points = new THREE.Points(geo, this.beaconMat);
        points.frustumCulled = false;
        this.scene.add(points);
    }

    _build() {
        const R = this.state.random;
        const mat = this._material();

        const geo = new THREE.BoxGeometry(1, 1, 1);
        geo.translate(0, 0.5, 0);

        const centers = blockCenters();
        const cells = [];
        for (const x of centers) for (const z of centers) {
            if (Math.hypot(x, z) < CITY.PLAZA) continue;
            cells.push([x, z]);
        }

        this.city = new THREE.InstancedMesh(geo, mat, cells.length);
        const dummy = new THREE.Object3D();
        const col = new THREE.Color();
        const tops = [];
        let n = 0;
        for (const [x, z] of cells) {
            if (R() < 0.08) continue;                        // the odd empty lot
            const d = Math.hypot(x, z);
            const core = Math.max(0, 1 - d / 1800);
            const h = 25 + R() * 55 + Math.pow(core, 3) * 750 * (0.55 + R() * 0.45);
            const w = 28 + R() * 18, depth = 28 + R() * 18;
            const ox = (R() - 0.5) * (CITY.BLOCK - w), oz = (R() - 0.5) * (CITY.BLOCK - depth);
            const cx = x + ox, cz = z + oz;

            dummy.position.set(cx, 0, cz);
            dummy.scale.set(w, h, depth);
            dummy.updateMatrix();
            this.city.setMatrixAt(n, dummy.matrix);
            // Mostly cool blue-grey glass towers, with some warm stone among them
            const stone = R() < 0.3;
            col.setHSL(stone ? 0.07 + R() * 0.04 : 0.6 + (R() - 0.5) * 0.08, stone ? 0.2 : 0.2, (stone ? 0.14 : 0.08) + R() * 0.1);
            this.city.setColorAt(n, col);
            n++;

            if (h > 130) tops.push(new THREE.Vector3(cx, h + 1.5, cz));
            this._addToGrid({ cx, cz, minX: cx - w / 2, maxX: cx + w / 2, minZ: cz - depth / 2, maxZ: cz + depth / 2, maxY: h });
        }
        this.city.count = n;
        this.city.instanceMatrix.needsUpdate = true;
        this.city.instanceColor.needsUpdate = true;
        this.city.computeBoundingSphere();
        this.scene.add(this.city);
        this._beacons(tops);
    }

    update(time, scale) {
        this.beaconMat.uniforms.uTime.value = time;
        this.beaconMat.uniforms.uScale.value = scale;
    }
}
