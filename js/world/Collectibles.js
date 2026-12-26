/**
 * js/world/Collectibles.js — Golden rings laid out as fly-through chains, one per district.
 *
 * Chains of six turn collecting into flying a line: the first starts in the
 * plaza and runs down the avenue ahead of the spawn; the rest are either low
 * "canyon runs" along avenues or arcs above the rooftops, spread across the
 * city. Fly a whole chain and its district gets its power back (see Power.js).
 * A beam of light stands over every chain that is still dark, so you can find
 * them from anywhere. Placement uses the seeded PRNG so every peer gets
 * identical rings.
 *
 * @ai-context
 *   WRITES    : state.score / highScore / comboCount / lastCollectTime / districtsLit.
 *   API       : update(dt, time, heroCenter), onCollect(combo), onChainDone(chain, lastRingPosition).
 *   NOTE      : collection tests the segment flown this frame (no tunnelling at boost speed).
 */
import * as THREE from 'three';
import { clamp } from '../core/math.js';
import { CITY } from './CityGenerator.js';

const PER_CHAIN = 6, SPACING = 50, RADIUS = 5, COLLECT_RADIUS = 6.5, COMBO_WINDOW = 3.5;
const MIN_APART = 720, MAX_OUT = 2500;
const _seg = new THREE.Vector3(), _rel = new THREE.Vector3();
const _hidden = new THREE.Matrix4().makeScale(0, 0, 0);

const BEAM_VERT = /* glsl */`
    varying vec3 vN; varying vec3 vView; varying float vY;
    void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vY = position.y;
        vN = normalize(mat3(modelMatrix) * normal);
        vView = normalize(cameraPosition - wp.xyz);
        gl_Position = projectionMatrix * viewMatrix * wp;
    }`;
const BEAM_FRAG = /* glsl */`
    uniform float uAlpha; uniform float uTime; uniform vec3 uColor;
    varying vec3 vN; varying vec3 vView; varying float vY;
    void main() {
        float edge = pow(abs(dot(normalize(vN), normalize(vView))), 2.0);
        float rise = smoothstep(0.0, 40.0, vY) * (1.0 - smoothstep(300.0, 1400.0, vY));
        float shimmer = 0.85 + 0.15 * sin(vY * 0.05 - uTime * 3.0);
        gl_FragColor = vec4(uColor * edge * rise * shimmer * uAlpha, 1.0);
    }`;

export class Collectibles {
    constructor(scene, state, onCollect) {
        this.scene = scene;
        this.state = state;
        this.onCollect = onCollect;
        this.rings = [];
        this._prev = null;

        this.geo = new THREE.TorusGeometry(RADIUS, 0.32, 8, 40);
        this.mat = new THREE.MeshStandardMaterial({
            color: 0xffcf4a, emissive: 0xffa31a, emissiveIntensity: 2.2, roughness: 0.25, metalness: 0.6,
        });

        this.chains = [];
        this.onChainDone = null;
        this.beamGeo = new THREE.CylinderGeometry(7, 7, 1400, 20, 1, true).translate(0, 700, 0);
        for (let c = 0; c < state.totalDistricts; c++) this._chain(c);
        state.totalRings = this.rings.length;
        this._instance();

        this.pops = Array.from({ length: 4 }, () => {
            const m = new THREE.Mesh(this.geo, new THREE.MeshBasicMaterial({
                color: 0xffe08a, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false,
            }));
            m.visible = false;
            scene.add(m);
            return { mesh: m, t: 1 };
        });
    }

    _chain(index) {
        const R = this.state.random;
        const path = [];
        if (index === 0) {
            // Welcome chain: out of the plaza, down the avenue ahead, climbing gently
            for (let i = 0; i < PER_CHAIN; i++) path.push(new THREE.Vector3(0, 10 + i * 7, -45 - i * SPACING));
        } else if (index % 2 === 1) {
            // Canyon run along an avenue, weaving slightly
            const alongX = R() < 0.5, dir = R() < 0.5 ? 1 : -1;
            const [ax, az] = this._spot(R);
            const k = Math.round((alongX ? az : ax) / CITY.PERIOD);
            const start = (alongX ? ax : az) - dir * SPACING * 2.5;
            const y = 15 + R() * 40, phase = R() * 6;
            for (let i = 0; i < PER_CHAIN; i++) {
                const along = start + dir * i * SPACING, across = k * CITY.PERIOD + Math.sin(phase + i * 0.9) * 12;
                path.push(alongX ? new THREE.Vector3(along, y + i * 3, across) : new THREE.Vector3(across, y + i * 3, along));
            }
        } else {
            // Arc above the rooftops
            const [sx, sz] = this._spot(R);
            let heading = R() * Math.PI * 2, y = 90 + R() * 220;
            const climb = (R() - 0.5) * 16, turn = (R() - 0.5) * 0.5;
            const p = new THREE.Vector3(sx + Math.sin(heading) * SPACING * 2.5, 0, sz + Math.cos(heading) * SPACING * 2.5);
            for (let i = 0; i < PER_CHAIN; i++) {
                y = Math.max(clamp(y + climb, 40, 420), this._roofAt(p.x, p.z) + 18);
                path.push(new THREE.Vector3(p.x, y, p.z));
                heading += turn;
                p.x -= Math.sin(heading) * SPACING;
                p.z -= Math.cos(heading) * SPACING;
            }
        }
        const chain = { index, rings: [], left: PER_CHAIN, lit: false, fade: 1 };
        path.forEach((pos, i) => {
            // Rings are drawn together as one instanced mesh (see _instance); each
            // one here is just where it sits and which way it faces.
            const ring = new THREE.Object3D();
            ring.position.copy(pos);
            const next = path[i + 1] || pos.clone().multiplyScalar(2).sub(path[i - 1]);
            ring.lookAt(next);
            ring.updateMatrix();
            ring.userData.active = true;
            ring.userData.chain = chain;
            ring.userData.slot = this.rings.length;
            this.rings.push(ring);
            chain.rings.push(ring);
        });
        chain.centre = path.reduce((a, b) => a.add(b), new THREE.Vector3()).divideScalar(path.length);

        // A beam over the first ring, so a dark chain can be found from anywhere
        chain.beam = new THREE.Mesh(this.beamGeo, new THREE.ShaderMaterial({
            uniforms: { uAlpha: { value: 0 }, uTime: { value: 0 }, uColor: { value: new THREE.Color(1.0, 0.55, 0.16).multiplyScalar(1.1) } },
            vertexShader: BEAM_VERT, fragmentShader: BEAM_FRAG,
            transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
        }));
        chain.beam.position.set(path[0].x, 0, path[0].z);
        chain.beam.frustumCulled = false;
        this.scene.add(chain.beam);
        this.chains.push(chain);
    }

    /** Every ring in one draw call. A collected ring is scaled to nothing. */
    _instance() {
        this.ringMesh = new THREE.InstancedMesh(this.geo, this.mat, this.rings.length);
        for (const ring of this.rings) this.ringMesh.setMatrixAt(ring.userData.slot, ring.matrix);
        this.ringMesh.instanceMatrix.needsUpdate = true;
        this.ringMesh.computeBoundingSphere();
        this.scene.add(this.ringMesh);
    }

    /** A point for a new chain: inside the city, and well apart from the others. */
    _spot(R) {
        let best = null, bestGap = -1;
        for (let i = 0; i < 40; i++) {
            const a = R() * Math.PI * 2, d = 600 + R() * (MAX_OUT - 600);
            const x = Math.cos(a) * d, z = Math.sin(a) * d;
            let gap = Infinity;
            for (const c of this.chains) gap = Math.min(gap, Math.hypot(x - c.centre.x, z - c.centre.z));
            if (gap >= MIN_APART) return [x, z];
            if (gap > bestGap) { bestGap = gap; best = [x, z]; }
        }
        return best;
    }

    /** Tallest roof within a ring's reach of (x, z). */
    _roofAt(x, z) {
        const s = this.state, bs = s.bucketSize, M = RADIUS + 6;
        let top = 0;
        for (let ox = -1; ox <= 1; ox++) for (let oz = -1; oz <= 1; oz++) {
            for (const b of s.spatialGrid.get(`${Math.floor(x / bs) + ox},${Math.floor(z / bs) + oz}`) || []) {
                if (x > b.minX - M && x < b.maxX + M && z > b.minZ - M && z < b.maxZ + M) top = Math.max(top, b.maxY);
            }
        }
        return top;
    }

    update(dt, time, hero) {
        const s = this.state;
        this.mat.emissiveIntensity = 2 + 0.45 * Math.sin(time * 3);
        if (s.comboCount > 0 && time - s.lastCollectTime > COMBO_WINDOW) s.comboCount = 0;

        // Test the whole path travelled this frame, so fast flight can't skip a ring
        const prev = this._prev || hero;
        _seg.subVectors(hero, prev);
        const segLen2 = _seg.lengthSq();
        for (const ring of this.rings) {
            if (!ring.userData.active) continue;
            _rel.subVectors(ring.position, prev);
            const t = segLen2 > 0 ? clamp(_rel.dot(_seg) / segLen2, 0, 1) : 0;
            if (_rel.addScaledVector(_seg, -t).lengthSq() > COLLECT_RADIUS * COLLECT_RADIUS) continue;
            ring.userData.active = false;
            this.ringMesh.setMatrixAt(ring.userData.slot, _hidden);
            this.ringMesh.instanceMatrix.needsUpdate = true;
            const chain = ring.userData.chain;
            if (--chain.left === 0) {
                chain.lit = true;
                s.districtsLit++;
                this.onChainDone?.(chain, ring.position);
            }
            s.score++;
            if (s.score > s.highScore) {
                s.highScore = s.score;
                try { localStorage.setItem('luminary_highscore', String(s.highScore)); } catch { /* storage blocked */ }
            }
            s.comboCount = s.lastCollectTime > 0 && time - s.lastCollectTime < COMBO_WINDOW ? s.comboCount + 1 : 1;
            s.lastCollectTime = time;
            this._pop(ring);
            this.onCollect(s.comboCount);
        }
        this._prev = (this._prev || new THREE.Vector3()).copy(hero);

        // Beams: bright from afar, gone when you are close enough to see the rings
        for (const c of this.chains) {
            c.fade = Math.max(0, c.fade - (c.lit ? dt * 0.7 : 0));
            const near = THREE.MathUtils.smoothstep(Math.hypot(hero.x - c.beam.position.x, hero.z - c.beam.position.z), 90, 320);
            const u = c.beam.material.uniforms;
            u.uAlpha.value = c.fade * near * (c.left < PER_CHAIN ? 0.5 : 1);
            u.uTime.value = time;
            c.beam.visible = u.uAlpha.value > 0.003;
        }

        for (const p of this.pops) {
            if (p.t >= 1) continue;
            p.t = Math.min(1, p.t + dt * 3);
            p.mesh.scale.setScalar(1 + p.t * 0.8);
            p.mesh.material.opacity = (1 - p.t) * 0.9;
            if (p.t >= 1) p.mesh.visible = false;
        }
    }

    _pop(ring) {
        const p = this.pops.find(q => q.t >= 1) || this.pops[0];
        p.t = 0;
        p.mesh.visible = true;
        p.mesh.position.copy(ring.position);
        p.mesh.quaternion.copy(ring.quaternion);
    }
}
