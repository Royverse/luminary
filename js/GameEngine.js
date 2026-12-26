/**
 * js/GameEngine.js — Renderer, scene, post-processing and the frame loop.
 *
 * Frame order: Physics → Race → Animation (pose, cape, effects) → Rings →
 * Power → World → Multiplayer → Camera → Audio → HUD → render.
 *
 * Before launch the engine runs in attract mode: the city is built and a slow
 * aerial camera drifts over it behind the title screen.
 *
 * Quality is adaptive: the engine starts at the device's pixel ratio (capped)
 * with bloom, watches the median frame time, and steps down until the frame
 * fits, giving up what shows least first: multisampling (barely visible at a
 * high pixel ratio), then pixel ratio, then bloom. It never steps back up, so
 * it can't oscillate. Bloom is blurred at half the usual resolution, which
 * looks the same for a soft glow at a quarter of the cost.
 *
 * @ai-context
 *   OWNS      : renderer, composer, scene, camera, clock; construction order; event wiring
 *               between Physics / Rings and the feedback systems (effects, audio, camera, HUD).
 *   API       : attract(), start(), quality (current level index).
 */
import * as THREE from 'three';
import { EffectComposer }   from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass }       from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass }  from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass }       from 'three/addons/postprocessing/OutputPass.js';
import { Power }            from './world/Power.js';
import { Environment, SUN_DIR } from './world/Environment.js';
import { CityGenerator }    from './world/CityGenerator.js';
import { Collectibles }     from './world/Collectibles.js';
import { CharacterRig }     from './entities/CharacterRig.js';
import { Physics }          from './systems/Physics.js';
import { Animation }        from './systems/Animation.js';
import { CameraController } from './systems/CameraController.js';
import { RaceManager }      from './systems/RaceManager.js';

const _hero = new THREE.Vector3();
const _look = new THREE.Vector3();
const DISTRICT_RADIUS = 760;

// msaa: samples for the scene target (touch screens never use it)
const LEVELS = [
    { dpr: 2,    msaa: 0, bloom: true },
    { dpr: 1.5,  msaa: 2, bloom: true },
    { dpr: 1.25, msaa: 2, bloom: true },
    { dpr: 1,    msaa: 4, bloom: true },
    { dpr: 1,    msaa: 0, bloom: true },
    { dpr: 1,    msaa: 0, bloom: false },
    { dpr: 0.75, msaa: 0, bloom: false },
];
const BUDGET = 1 / 50;                   // step down while the median frame is slower than this

export class GameEngine {
    constructor(state, audio, ui, input) {
        this.state = state;
        this.audio = audio;
        this.ui    = ui;
        this.input = input;
        this.flightTime = 0;

        const touch = matchMedia('(pointer: coarse)').matches;
        this.touch = touch;
        // No multisampling on the canvas: the scene is drawn into the composer's
        // target, which multisamples when the quality level asks for it.
        this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 0.85;
        document.body.appendChild(this.renderer.domElement);

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.3, 9000);

        this.composer = new EffectComposer(this.renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType }));
        this.composer.addPass(new RenderPass(this.scene, this.camera));
        this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.5, 0.45, 1.05);
        const bloomSize = this.bloom.setSize.bind(this.bloom);
        this.bloom.setSize = (w, h) => bloomSize(Math.max(1, Math.round(w / 2)), Math.max(1, Math.round(h / 2)));
        this.composer.addPass(this.bloom);
        this.composer.addPass(new OutputPass());

        const cap = Math.min(devicePixelRatio || 1, touch ? 1.5 : 2);
        this.quality = LEVELS.findIndex(l => l.dpr <= cap);
        this._frameTimes = [];
        this._warmup = 2;
        this._applyQuality();
        addEventListener('resize', () => this._applyQuality());

        this.power       = new Power();
        this.environment = new Environment(this.scene, this.renderer, this.power);
        this.city        = new CityGenerator(this.scene, state, this.power);
        this.rig         = new CharacterRig(this.scene);
        // The hero is nearest the camera: draw it first so it hides what is behind it
        this.rig.player.traverse(o => { if (o.isMesh && !o.material.transparent) o.renderOrder = -1; });
        this.animation   = new Animation(state, this.rig, this.scene);
        this.cameraCtl   = new CameraController(this.scene, this.camera, state, this.rig);
        this.collectibles = new Collectibles(this.scene, state, combo => {
            audio.playCollect(combo);
            ui.ringCollected(combo);
        });
        this.collectibles.onChainDone = (chain, at) => this._districtLit(at);
        this.physics = new Physics(state, this.rig, {
            boost: () => {
                this.animation.shockwave();
                this.cameraCtl.kick();
                this.cameraCtl.addTrauma(0.25);
                audio.playSonicBoom();
            },
            land: (strength, position) => {
                this.animation.landingDust(position, strength);
                this.cameraCtl.addTrauma(Math.min(0.6, strength * 0.7));
                audio.playImpact(strength * 0.8);
            },
            impact: strength => {
                this.cameraCtl.addTrauma(Math.min(0.9, strength));
                ui.flashImpact(strength);
                audio.playImpact(strength);
            },
        });

        input.attachRenderer(this.renderer.domElement);
        this.race = null;
        this.multiplayer = null;
        this.clock = new THREE.Clock();
        this.time = 0;
    }

    _applyQuality() {
        const l = LEVELS[this.quality];
        const dpr = Math.min(l.dpr, devicePixelRatio || 1) || 1;
        const samples = this.touch ? 0 : l.msaa;
        for (const rt of [this.composer.renderTarget1, this.composer.renderTarget2]) {
            if (rt.samples !== samples) { rt.samples = samples; rt.dispose(); }
        }
        this.renderer.setPixelRatio(dpr);
        this.renderer.setSize(innerWidth, innerHeight);
        this.composer.setPixelRatio(dpr);
        this.composer.setSize(innerWidth, innerHeight);
        this.bloom.enabled = l.bloom;
        // With nothing to post-process, draw straight to the canvas
        this._direct = !l.bloom && samples === 0;
        this.camera.aspect = innerWidth / innerHeight;
        this.camera.updateProjectionMatrix();
    }

    /** Median frame time over ~1 s; step down a level while it is over budget. */
    _watchQuality(dt) {
        if ((this._warmup -= dt) > 0 || this.quality >= LEVELS.length - 1) return;
        this._frameTimes.push(dt);
        if (this._frameTimes.length < 50) return;
        const median = this._frameTimes.sort((a, b) => a - b)[25];
        this._frameTimes.length = 0;
        if (median > BUDGET) {
            this.quality++;
            this._applyQuality();
            this._warmup = 1;
        }
    }

    /** Fly-over behind the title screen. */
    attract() {
        this.renderer.setAnimationLoop(() => {
            const dt = Math.min(this.clock.getDelta(), 0.1);
            this.time += dt;
            const a = this.time * 0.035;
            // Drift high over the avenue, looking down it into the sunset
            this.camera.position.set(Math.sin(a) * 260, 230 + Math.sin(a * 1.7) * 25, 520 + Math.cos(a) * 120);
            _look.set(SUN_DIR.x * 1200, 40, SUN_DIR.z * 1200 - 200);
            this.camera.lookAt(_look);
            this.collectibles.update(dt, this.time, this.rig.centerWorld(_hero));
            this._world(dt, _hero);
            this._render(dt);
        });
    }

    start() {
        this.race = this.state.isMultiplayer ? new RaceManager(this.state, this.scene, this.rig, this.ui) : null;
        this.race?.startRace();
        this.clock.getDelta();
        this.renderer.setAnimationLoop(() => this._frame());
    }

    _districtLit(at) {
        const s = this.state;
        const all = s.districtsLit >= s.totalDistricts;
        if (all) this.power.finale(at.x, at.z);
        else this.power.light(at.x, at.z, DISTRICT_RADIUS);
        this.audio.playDistrict(all);
        this.cameraCtl.addTrauma(0.12);
        this.ui.districtLit(s.districtsLit, s.totalDistricts);
        if (all && !s.isMultiplayer) {
            const t = this.flightTime;
            const best = s.bestCityTime === 0 || t < s.bestCityTime;
            if (best) {
                s.bestCityTime = t;
                try { localStorage.setItem('luminary_best_city', t.toFixed(1)); } catch { /* storage blocked */ }
            }
            setTimeout(() => this.ui.finale(t, s.bestCityTime, best), 2600);
        }
    }

    _world(dt, hero) {
        this.power.update(dt);
        const scale = this.renderer.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2));
        this.environment.update(hero, this.time, scale);
        this.city.update(this.time, scale, this.camera.position);
    }

    _render(dt) {
        this._watchQuality(dt);
        if (!this._direct) this.composer.render(dt);
        else this.renderer.render(this.scene, this.camera);
    }

    _frame() {
        const dt = Math.min(this.clock.getDelta(), 0.1);
        this.time += dt;
        const time = this.time;
        const s = this.state;
        if (s.districtsLit < s.totalDistricts) this.flightTime += dt;

        s.showWings !== this.rig.wings.visible && this.rig.setWingsVisible(s.showWings);
        this.physics.update(dt);
        this.race?.update(dt);
        this.animation.update(dt, time);
        this.collectibles.update(dt, time, this.rig.centerWorld(_hero));
        this._world(dt, _hero);
        this.multiplayer?.update(dt, this.camera);
        this.cameraCtl.update(dt, time);
        this.audio.update(dt, s);
        this.ui.update(dt, s, this.flightTime);

        this._render(dt);
    }
}
