/**
 * js/world/Environment.js — Sky, light, fog, the street-level ground and traffic.
 *
 * Dusk, with the sun on the horizon at the end of the avenue you spawn on. The
 * fog is a height fog that takes the sun's colour when you look toward it, so
 * the streets sit in haze and the rooftops stand clear. The ground texture is
 * one 480 m tile of the street pattern, mapped in world space; its street lamps
 * and the traffic on the avenues only come on where the city has power.
 *
 * @ai-context
 *   API : update(heroPosition, time, pointScale) — recentres the ground plane,
 *         advances traffic. SUN_DIR is the direction toward the sun.
 */
import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { CITY } from './CityGenerator.js';
import { POWER_GLSL } from './Power.js';

const SUN_PHI = Math.PI * 0.496, SUN_THETA = Math.PI * 1.04;
export const SUN_DIR = new THREE.Vector3().setFromSphericalCoords(1, SUN_PHI, SUN_THETA);
const SUN_GLOW = new THREE.Color(1.0, 0.5, 0.22);
const FOG_HEIGHT = 170;

// Height fog for every material that uses fog: thick in the streets, thin over
// the roofs, warm toward the sun. World position comes from the view matrix
// (its rotation is orthonormal, so the inverse is the transpose).
const f3 = v => `vec3(${v.r ?? v.x}, ${v.g ?? v.y}, ${v.b ?? v.z})`.replace(/(\d+\.\d{5})\d+/g, '$1');
const H = FOG_HEIGHT.toFixed(1);
THREE.ShaderChunk.fog_pars_vertex = '#ifdef USE_FOG\n varying float vFogDepth;\n varying vec3 vFogWorld;\n#endif';
THREE.ShaderChunk.fog_vertex = '#ifdef USE_FOG\n vFogDepth = - mvPosition.z;\n vFogWorld = (mvPosition.xyz - viewMatrix[3].xyz) * mat3(viewMatrix);\n#endif';
THREE.ShaderChunk.fog_pars_fragment = `#ifdef USE_FOG
 uniform vec3 fogColor;
 varying float vFogDepth;
 varying vec3 vFogWorld;
 uniform float fogDensity;
#endif`;
THREE.ShaderChunk.fog_fragment = `#ifdef USE_FOG
 vec3 fogRay = vFogWorld - cameraPosition;
 float fogDist = length(fogRay);
 vec3 fogDir = fogRay / max(fogDist, 1e-3);
 float fogBase = fogDensity * exp(-max(cameraPosition.y, 0.0) / ${H});
 float fogK = fogDir.y * fogDist / ${H};
 float fogPath = abs(fogK) > 1e-3 ? ${H} * (1.0 - exp(-fogK)) / fogDir.y : fogDist;
 float fogFactor = 1.0 - exp(-(fogBase * fogPath + fogDist * fogDensity * 0.12));
 float fogSun = pow(max(dot(fogDir, ${f3(SUN_DIR)}), 0.0), 5.0);
 vec3 fogTint = mix(fogColor, ${f3(SUN_GLOW)}, fogSun * 0.85);
 gl_FragColor.rgb = mix(gl_FragColor.rgb, fogTint, clamp(fogFactor, 0.0, 1.0));
#endif`;

export class Environment {
    constructor(scene, renderer, power) {
        this.scene = scene;
        this.renderer = renderer;
        this.power = power;
        scene.fog = new THREE.FogExp2(0x2b3150, 0.0011);
        this._buildSky();
        this._buildLights();
        this._buildGround();
        this._buildTraffic();
    }

    _buildSky() {
        const sky = new Sky();
        sky.scale.setScalar(10000);
        // Drawn after the city and the ground, so only the sky you can see is shaded
        sky.renderOrder = 2;
        const u = sky.material.uniforms;
        u.turbidity.value = 6;
        u.rayleigh.value = 2.2;
        u.mieCoefficient.value = 0.006;
        u.mieDirectionalG.value = 0.88;
        u.sunPosition.value.copy(SUN_DIR);
        this.scene.add(sky);

        // Bake the sky once so glass and metal reflect the sunset
        const pmrem = new THREE.PMREMGenerator(this.renderer);
        this.scene.environment = pmrem.fromScene(sky).texture;
        pmrem.dispose();
    }

    _buildLights() {
        this.scene.add(new THREE.HemisphereLight(0x5a6fa8, 0x150f18, 0.9));
        const sun = new THREE.DirectionalLight(0xff9a5c, 2.4);
        sun.position.copy(SUN_DIR).multiplyScalar(500);
        this.scene.add(sun);
        const sky = new THREE.DirectionalLight(0x8ea8ff, 0.5);
        sky.position.set(-200, 400, 300);
        this.scene.add(sky);
    }

    _buildGround() {
        const PX = 1024, m = PX / CITY.PERIOD;          // pixels per metre
        const canvas = () => { const c = document.createElement('canvas'); c.width = c.height = PX; return [c, c.getContext('2d')]; };
        const [c, g] = canvas();
        const [lc, l] = canvas();

        g.fillStyle = '#0b0d14';                        // asphalt
        g.fillRect(0, 0, PX, PX);
        l.fillStyle = '#000';
        l.fillRect(0, 0, PX, PX);

        // Tile is offset by half a period so the avenue sits in the middle
        const blocks = CITY.BLOCK_CENTERS.map(v => (((v + CITY.PERIOD / 2) % CITY.PERIOD) + CITY.PERIOD) % CITY.PERIOD);
        const half = CITY.BLOCK / 2;
        const lamp = (x, y, r) => {
            const grd = l.createRadialGradient(x, y, 0, x, y, r);
            grd.addColorStop(0, 'rgba(255,205,150,1)');
            grd.addColorStop(0.12, 'rgba(255,170,90,0.5)');
            grd.addColorStop(1, 'rgba(255,140,60,0)');
            l.fillStyle = grd;
            l.fillRect(x - r, y - r, r * 2, r * 2);
        };
        for (const bx of blocks) for (const bz of blocks) {
            g.fillStyle = '#181b25';                    // sidewalk
            g.fillRect((bx - half) * m, (bz - half) * m, CITY.BLOCK * m, CITY.BLOCK * m);
            g.fillStyle = '#10121a';                    // lot
            g.fillRect((bx - half + 3) * m, (bz - half + 3) * m, (CITY.BLOCK - 6) * m, (CITY.BLOCK - 6) * m);
            // Street lamps along the kerb, every ~17 m
            for (let t = -half; t <= half; t += CITY.BLOCK / 3) {
                for (const [x, y] of [[bx + t, bz - half - 2], [bx + t, bz + half + 2], [bx - half - 2, bz + t], [bx + half + 2, bz + t]]) {
                    lamp(x * m, y * m, 9 * m);
                }
            }
        }

        // Lane markings down each avenue
        g.strokeStyle = 'rgba(220, 210, 190, 0.12)';
        g.lineWidth = 1.5;
        g.setLineDash([18, 22]);
        g.beginPath();
        for (const o of [-9, 9]) {
            g.moveTo(PX / 2 + o * m, 0); g.lineTo(PX / 2 + o * m, PX);
            g.moveTo(0, PX / 2 + o * m); g.lineTo(PX, PX / 2 + o * m);
        }
        g.stroke();

        const tex = cv => {
            const t = new THREE.CanvasTexture(cv);
            t.wrapS = t.wrapT = THREE.RepeatWrapping;
            t.flipY = false;
            t.colorSpace = THREE.SRGBColorSpace;
            t.anisotropy = 8;
            return t;
        };

        // A modest, subdivided plane that follows the player (snapped to the street
        // period so the texture never slides). One giant quad loses depth precision
        // when clipped and can end up drawn in front of the hero.
        const SIZE = CITY.PERIOD * 40;
        const geo = new THREE.PlaneGeometry(SIZE, SIZE, 16, 16);
        geo.rotateX(-Math.PI / 2);
        // World-space UVs: one texture repeat per street period
        const pos = geo.attributes.position, uv = geo.attributes.uv;
        for (let i = 0; i < pos.count; i++) {
            uv.setXY(i, (pos.getX(i) + CITY.PERIOD / 2) / CITY.PERIOD, (pos.getZ(i) + CITY.PERIOD / 2) / CITY.PERIOD);
        }
        const mat = new THREE.MeshStandardMaterial({
            map: tex(c), emissive: 0xffffff, emissiveMap: tex(lc), roughness: 0.7, metalness: 0.15,
        });
        mat.onBeforeCompile = shader => {
            Object.assign(shader.uniforms, this.power.uniforms);
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vGroundXZ;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGroundXZ = (modelMatrix * vec4(position, 1.0)).xz;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\nvarying vec2 vGroundXZ;\n${POWER_GLSL}`)
                .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance *= 1.1 * cityPower(vGroundXZ);');
        };
        this.ground = new THREE.Mesh(geo, mat);
        this.ground.renderOrder = 1;                    // after the towers that stand on it
        this.scene.add(this.ground);
    }

    /** Head- and tail-lights on the avenues and streets: one point per car, moved in the shader. */
    _buildTraffic() {
        const lanes = [];
        const n = Math.floor(CITY.EXTENT / CITY.PERIOD);
        for (let k = -n; k <= n; k++) {
            for (const axis of [0, 1]) {
                for (const off of [-13, -6, 6, 13]) lanes.push([axis, k * CITY.PERIOD + off, Math.sign(off), 13 + Math.random() * 8, 110]);
                // Side streets: one lane each way, fewer cars
                for (let i = 0; i < CITY.BLOCK_CENTERS.length - 1; i++) {
                    const mid = k * CITY.PERIOD + (CITY.BLOCK_CENTERS[i] + CITY.BLOCK_CENTERS[i + 1]) / 2;
                    if (Math.abs(mid) > CITY.EXTENT) continue;
                    for (const off of [-3.5, 3.5]) lanes.push([axis, mid + off, Math.sign(off), 9 + Math.random() * 5, 22]);
                }
            }
        }
        const lane = [], phase = [];
        for (const [axis, across, dir, speed, cars] of lanes) {
            for (let i = 0; i < cars; i++) { lane.push(axis, across, dir, speed * (0.85 + Math.random() * 0.3)); phase.push(Math.random() * CITY.EXTENT * 2); }
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(phase.length * 3), 3));
        geo.setAttribute('lane', new THREE.Float32BufferAttribute(lane, 4));
        geo.setAttribute('phase', new THREE.Float32BufferAttribute(phase, 1));
        this.trafficMat = new THREE.ShaderMaterial({
            uniforms: { uTime: { value: 0 }, uScale: { value: 400 }, ...this.power.uniforms },
            vertexShader: /* glsl */`
                attribute vec4 lane; attribute float phase;
                uniform float uTime; uniform float uScale;
                varying vec3 vCol;
                ${POWER_GLSL}
                void main() {
                    float span = ${(CITY.EXTENT * 2).toFixed(1)};
                    float along = mod(phase + uTime * lane.w * lane.z, span) - span * 0.5;
                    vec3 p = lane.x < 0.5 ? vec3(along, 0.9, lane.y) : vec3(lane.y, 0.9, along);
                    vec4 mv = modelViewMatrix * vec4(p, 1.0);
                    float size = 2.4 * uScale / max(-mv.z, 0.1);
                    gl_PointSize = clamp(size, 1.0, 28.0);
                    float on = 0.06 + 0.94 * cityPower(p.xz);
                    on *= smoothstep(${CITY.PLAZA.toFixed(1)}, ${(CITY.PLAZA + 60).toFixed(1)}, length(p.xz));
                    vec3 col = lane.z > 0.0 ? vec3(1.0, 0.86, 0.66) * 2.2 : vec3(1.0, 0.1, 0.05) * 2.0;
                    vCol = col * on * min(1.0, size * 0.8);
                    gl_Position = projectionMatrix * mv;
                }`,
            fragmentShader: /* glsl */`
                varying vec3 vCol;
                void main() {
                    float d = length(gl_PointCoord - 0.5) * 2.0;
                    gl_FragColor = vec4(vCol * (1.0 - smoothstep(0.0, 1.0, d)), 1.0);
                }`,
            transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        });
        const points = new THREE.Points(geo, this.trafficMat);
        points.frustumCulled = false;
        this.scene.add(points);
    }

    /** Keep the ground centred under the player, in whole street periods. */
    update(center, time, pointScale) {
        this.ground.position.x = Math.round(center.x / CITY.PERIOD) * CITY.PERIOD;
        this.ground.position.z = Math.round(center.z / CITY.PERIOD) * CITY.PERIOD;
        this.trafficMat.uniforms.uTime.value = time;
        this.trafficMat.uniforms.uScale.value = pointScale;
    }
}
