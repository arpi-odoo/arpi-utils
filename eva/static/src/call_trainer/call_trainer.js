import { Component, onMounted, onPatched, onWillStart, onWillUnmount, proxy, signal, useProps } from "@odoo/owl";
import { browser } from "@web/core/browser/browser";
import { deserializeDateTime, formatDateTime } from "@web/core/l10n/dates";
import { _t } from "@web/core/l10n/translation";
import { RPCError } from "@web/core/network/rpc";
import { registry } from "@web/core/registry";
import { useService } from "@web/core/utils/hooks";
import { standardActionServiceProps } from "@web/webclient/actions/action_plugin";

const SETTINGS_STORAGE_KEY = "eva.call_trainer.settings";
const MAP_STORAGE_KEY = "eva.call_trainer.map_id";
const DEFAULT_SETTINGS = { round_count: 10, lives: 3, time_per_round: 10 };
const COUNTDOWN_SECONDS = 3;
const FEEDBACK_DELAY = { correct: 900, wrong: 2200, timeout: 2200 };
// While waiting for the others to finish, check now and then in case one of
// them left without a word (the server then ends their training).
const RESULTS_POLL_DELAY = 15000;
// The home page and the lobby are kept up to date through the bus, and also
// refreshed now and then in case a notification is missed (websocket down or
// not reachable through the proxy, tab asleep...): joining or starting a
// training must never depend on a manual reload.
const LIVE_POLL_DELAY = 4000;
const TRAINING_MODEL = "eva.call.training";
const PARTICIPANT_MODEL = "eva.call.training.participant";

/**
 * Bundles of all the trainer images of a map, by (versioned) URL, shared by
 * the whole page: each is downloaded once, in a single request, and its
 * images are then shown from memory. A bundle is
 * ``{ promise, urls, loaded, total, listeners }`` where ``urls`` maps image
 * keys to in-memory blob URLs once ready.
 */
const imageBundles = new Map();

function loadImageBundle(url) {
    let bundle = imageBundles.get(url);
    if (!bundle) {
        bundle = { urls: null, loaded: 0, total: 0, images: [], listeners: new Set() };
        const notify = () => bundle.listeners.forEach((listener) => listener());
        bundle.promise = fetchImageBundle(url, bundle, notify)
            .catch(() => {
                // Rounds then fall back to loading their image on their own;
                // try the bundle again next time.
                imageBundles.delete(url);
                bundle.urls = {};
            })
            .finally(notify);
        imageBundles.set(url, bundle);
    }
    return bundle;
}

/**
 * Download a bundle (see ``/eva/call_trainer/<map>/images``), reporting its
 * progress, and turn it into decoded in-memory images.
 */
async function fetchImageBundle(url, bundle, notify) {
    const response = await browser.fetch(url);
    if (!response.ok) {
        throw new Error(`Could not load the images (${response.status})`);
    }
    bundle.total = Number(response.headers.get("Content-Length")) || 0;
    const reader = response.body.getReader();
    const chunks = [];
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        chunks.push(chunk.value);
        bundle.loaded += chunk.value.length;
        notify();
    }
    const data = new Uint8Array(bundle.loaded);
    let offset = 0;
    for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.length;
    }

    const headerLength = new DataView(data.buffer).getUint32(0);
    const header = JSON.parse(new TextDecoder().decode(data.subarray(4, 4 + headerLength)));
    offset = 4 + headerLength;
    const urls = {};
    for (const [key, mimetype, size] of header) {
        urls[key] = URL.createObjectURL(new Blob([data.subarray(offset, offset + size)], { type: mimetype }));
        offset += size;
    }
    // Decode them now rather than when shown, and keep them referenced so
    // that they stay decoded.
    bundle.images = Object.values(urls).map((src) => Object.assign(new Image(), { src }));
    await Promise.all(bundle.images.map((image) => image.decode().catch(() => {})));
    bundle.urls = urls;
}

/**
 * Call Trainer: shows a random image of a map's spot and asks for its call
 * name. Screens: "home" (settings, open lobbies, history), "lobby" (waiting
 * for players), "countdown" / "round" / "feedback" (playing), "results".
 *
 * Every participant plays the same pre-drawn rounds at their own pace; the
 * server owns the timer and the answer checking, the client only displays.
 * Other players' progress comes through the bus channel of the training.
 */
export class CallTrainer extends Component {
    static template = "eva.CallTrainer";

    props = useProps(standardActionServiceProps);
    answerInput = signal.ref();

    setup() {
        this.orm = useService("orm");
        this.action = useService("action");
        this.notification = useService("notification");
        this.busService = useService("bus_service");

        const { params = {}, context = {} } = this.props.action;
        this.mapId = params.map_id || (context.active_model === "eva.map" && context.active_id) || false;
        this.trainingId = params.training_id || this.props.resId || false;
        this.channel = null;
        this.timer = null;
        this.feedbackTimeout = null;
        this.countdownTimer = null;
        this.refreshTimeout = null;
        this.pollTimer = null;
        this.livePollTimer = null;
        this.livePolling = false;
        this.focusAnswer = false;
        // URL of the image bundle of the current map (see loadImageBundle).
        this.imagesUrl = false;
        this.stopWatchingImages = () => {};

        this.state = proxy({
            screen: "loading",
            home: null,
            maps: [],
            training: null,
            settings: this.loadSettings(),
            round: null,
            answer: "",
            feedback: null,
            timeLeft: 0,
            countdown: 0,
            images: { ready: false, urls: {}, loaded: 0, total: 0 },
            busy: false,
        });

        const unsubscribeTraining = this.busService.subscribe("eva.call.training/updated", (payload) => {
            if (payload.training_id === this.trainingId) {
                this.scheduleRefresh();
            }
        });
        const unsubscribeLobbies = this.busService.subscribe("eva.call.training/lobbies_updated", (payload) => {
            if (this.state.screen === "home" && payload.map_id === Number(this.mapId)) {
                this.scheduleRefresh();
            }
        });
        this.unsubscribe = () => {
            unsubscribeTraining();
            unsubscribeLobbies();
        };

        this.onKeydown = (ev) => {
            if (ev.key === "Enter" && this.state.screen === "feedback") {
                ev.preventDefault();
                this.continueAfterFeedback();
            }
        };

        onWillStart(() => this.load());
        // Mobile apps suspend the page (and its websocket) in the background,
        // e.g. while sharing the invite link: catch up as soon as it's back.
        this.onVisibilityChange = () => {
            if (!document.hidden) {
                this.livePoll();
            }
        };

        onMounted(() => {
            browser.addEventListener("keydown", this.onKeydown);
            document.addEventListener("visibilitychange", this.onVisibilityChange);
            this.livePollTimer = browser.setInterval(() => this.livePoll(), LIVE_POLL_DELAY);
        });
        onPatched(() => {
            const input = this.answerInput();
            if (this.focusAnswer && input) {
                this.focusAnswer = false;
                input.focus();
            }
        });
        onWillUnmount(() => {
            browser.removeEventListener("keydown", this.onKeydown);
            document.removeEventListener("visibilitychange", this.onVisibilityChange);
            this.unsubscribe();
            this.leaveChannel();
            this.stopTimers();
            browser.clearTimeout(this.refreshTimeout);
            browser.clearInterval(this.livePollTimer);
            this.stopWatchingImages();
        });
    }

    // ------------------------------------------------------------------
    // Getters
    // ------------------------------------------------------------------

    get training() {
        return this.state.training;
    }

    get me() {
        return this.training?.me || false;
    }

    get timeRatio() {
        const total = this.training?.time_per_round || 1;
        return Math.max(0, Math.min(1, this.state.timeLeft / total));
    }

    get timerBarClass() {
        if (this.timeRatio < 0.3) {
            return "bg-danger";
        }
        return this.timeRatio < 0.6 ? "bg-warning" : "bg-success";
    }

    get livesDisplay() {
        // One heart per allowed mistake, filled while still available.
        const total = this.training.lives;
        const left = Math.max(0, this.me?.lives_left ?? total);
        return total <= 10 ? { hearts: [...Array(total).keys()].map((i) => i < left) } : { text: `${left} / ${total}` };
    }

    get canPlay() {
        return Boolean(this.state.home?.call_count);
    }

    get myAnswers() {
        return this.me?.answers || [];
    }

    avatarUrl(userId) {
        return `/web/image/res.users/${userId}/avatar_128`;
    }

    formatSeconds(seconds) {
        return seconds ? `${seconds.toFixed(2)}s` : "-";
    }

    formatDate(date) {
        return date ? formatDateTime(deserializeDateTime(date), { showSeconds: false }) : "";
    }

    participantStatus(participant) {
        if (participant.state === "finished") {
            return _t("Finished");
        }
        if (participant.state === "playing") {
            return _t("Round %(current)s / %(total)s", {
                current: Math.min(participant.answered_count + 1, this.training.round_count),
                total: this.training.round_count,
            });
        }
        return _t("Ready");
    }

    // ------------------------------------------------------------------
    // Settings
    // ------------------------------------------------------------------

    loadSettings() {
        try {
            const stored = JSON.parse(browser.localStorage.getItem(SETTINGS_STORAGE_KEY) || "{}");
            return { ...DEFAULT_SETTINGS, ...stored };
        } catch {
            return { ...DEFAULT_SETTINGS };
        }
    }

    saveSettings() {
        try {
            browser.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(this.state.settings));
        } catch {
            // Remembering the settings is a convenience only.
        }
    }

    onSettingInput(name, ev) {
        const value = parseInt(ev.target.value, 10);
        this.state.settings[name] = Number.isNaN(value) ? DEFAULT_SETTINGS[name] : value;
    }

    // ------------------------------------------------------------------
    // Loading & navigation
    // ------------------------------------------------------------------

    async load() {
        if (this.trainingId) {
            await this.openTraining(this.trainingId, { initial: true });
        } else {
            await this.loadHome();
        }
    }

    async loadHome() {
        this.stopTimers();
        this.leaveChannel();
        this.trainingId = false;
        // Switch screens before dropping the training: the lobby/game/results
        // templates would otherwise re-render with a null training while the
        // home data loads.
        this.state.screen = "loading";
        this.state.training = null;
        this.props.updateActionState?.({ resId: false });
        if (!this.state.maps.length) {
            this.state.maps = await this.orm.searchRead("eva.map", [["call_ids", "!=", false]], ["name"]);
        }
        // Opened from the menu: the last map played, else the first one.
        if (!this.mapId) {
            const lastMapId = Number(browser.localStorage.getItem(MAP_STORAGE_KEY));
            const map = this.state.maps.find((m) => m.id === lastMapId) || this.state.maps[0];
            this.mapId = map?.id || false;
        }
        if (this.mapId) {
            this.state.home = await this.orm.call(TRAINING_MODEL, "get_trainer_home", [this.mapId]);
            // Load the images right away, so that a training can start at once.
            this.loadImages(this.state.home.images_url);
            this.channel = this.state.home.channel;
            this.busService.addChannel(this.channel);
        } else {
            this.state.home = null;
        }
        this.state.screen = "home";
    }

    get mapOptions() {
        // The current map may have no call yet (opened from its form).
        const maps = this.state.maps;
        const current = this.state.home?.map;
        return current && !maps.some((m) => m.id === current.id) ? [current, ...maps] : maps;
    }

    onMapChange(ev) {
        this.mapId = Number(ev.target.value);
        try {
            browser.localStorage.setItem(MAP_STORAGE_KEY, String(this.mapId));
        } catch {
            // Remembering the map is a convenience only.
        }
        this.loadHome();
    }

    async openTraining(trainingId, { initial = false } = {}) {
        this.stopTimers();
        this.leaveChannel();
        this.trainingId = trainingId;
        this.props.updateActionState?.({ resId: trainingId });
        try {
            await this.refreshTraining();
        } catch (error) {
            if (!initial) {
                throw error;
            }
            // Deleted training (e.g. an empty lobby) in a stale URL.
            await this.loadHome();
            return;
        }
        this.mapId = this.training.map.id;
        this.channel = this.training.channel;
        this.busService.addChannel(this.channel);
    }

    leaveChannel() {
        if (this.channel) {
            this.busService.deleteChannel(this.channel);
            this.channel = null;
        }
    }

    scheduleRefresh() {
        browser.clearTimeout(this.refreshTimeout);
        this.refreshTimeout = browser.setTimeout(() => {
            if (this.state.screen === "home") {
                this.refreshHome();
            } else {
                this.refreshTraining();
            }
        }, 150);
    }

    async refreshHome() {
        const mapId = this.mapId;
        if (!mapId) {
            return;
        }
        const home = await this.orm.silent.call(TRAINING_MODEL, "get_trainer_home", [mapId]);
        if (this.state.screen === "home" && this.mapId === mapId) {
            this.state.home = home;
            this.loadImages(home.images_url);
        }
    }

    /**
     * Safety net for the bus on the screens waiting for others: the open
     * trainings on the home page, and the players / start in the lobby.
     */
    async livePoll() {
        if (this.livePolling || document.hidden) {
            return;
        }
        this.livePolling = true;
        try {
            if (this.state.screen === "home") {
                await this.refreshHome();
            } else if (this.state.screen === "lobby") {
                await this.refreshTraining({ silent: true });
            }
        } catch (error) {
            // Network hiccups are retried at the next tick; a server error in
            // the lobby means it's gone (e.g. everyone else left).
            if (error instanceof RPCError && this.state.screen === "lobby") {
                await this.loadHome();
            }
        } finally {
            this.livePolling = false;
        }
    }

    async refreshTraining({ silent = false } = {}) {
        if (!this.trainingId) {
            return;
        }
        const previousState = this.training?.state;
        const orm = silent ? this.orm.silent : this.orm;
        const training = await orm.call(TRAINING_MODEL, "get_trainer_state", [[this.trainingId]]);
        if (training.id !== this.trainingId) {
            return; // Navigated away meanwhile.
        }
        this.state.training = training;
        this.loadImages(training.images_url);
        this.syncScreen(previousState);
    }

    /**
     * Load all the images of the map (all of them, not only the drawn ones,
     * so that nothing is revealed) in a single request, before the rounds
     * need them, so that the timer never runs while an image is loading.
     */
    loadImages(url) {
        if (url === this.imagesUrl) {
            return;
        }
        this.stopWatchingImages();
        this.imagesUrl = url;
        if (!url) {
            this.state.images = { ready: true, urls: {}, loaded: 0, total: 0 };
            this.stopWatchingImages = () => {};
            return;
        }
        const bundle = loadImageBundle(url);
        const update = () => {
            this.state.images = {
                ready: Boolean(bundle.urls),
                urls: bundle.urls || {},
                loaded: bundle.loaded,
                total: bundle.total,
            };
        };
        bundle.listeners.add(update);
        this.stopWatchingImages = () => bundle.listeners.delete(update);
        update();
    }

    async waitForImages() {
        await imageBundles.get(this.imagesUrl)?.promise;
    }

    get isLoadingImages() {
        return Boolean(this.imagesUrl) && !this.state.images.ready;
    }

    get imagesProgress() {
        const { loaded, total } = this.state.images;
        return total ? Math.min(100, Math.floor((100 * loaded) / total)) : 0;
    }

    /** In-memory image if in the bundle, else loaded on its own. */
    imageSrc(key) {
        const mapId = this.training?.map.id || this.mapId;
        return this.state.images.urls[key] || `/eva/call_trainer/${mapId}/image/${key}`;
    }

    syncScreen(previousState) {
        const training = this.training;
        if (training.state === "lobby") {
            this.state.screen = "lobby";
            return;
        }
        if (training.state === "running" && this.me?.state === "playing") {
            if (["countdown", "round", "feedback"].includes(this.state.screen)) {
                return; // Someone else's progress: only the leaderboard changes.
            }
            if (previousState === "lobby" || this.me.answered_count === 0) {
                this.startCountdown();
            } else {
                this.nextRound();
            }
            return;
        }
        this.stopTimers();
        this.state.screen = "results";
        if (training.state === "running") {
            this.pollTimer = browser.setTimeout(() => this.refreshTraining(), RESULTS_POLL_DELAY);
        }
    }

    // ------------------------------------------------------------------
    // Home & lobby actions
    // ------------------------------------------------------------------

    async createTraining(solo) {
        this.saveSettings();
        const { round_count, lives, time_per_round } = this.state.settings;
        const trainingId = await this.orm.call(TRAINING_MODEL, "create_training", [
            this.mapId, round_count, lives, time_per_round,
        ], { solo });
        await this.openTraining(trainingId);
    }

    async joinTraining(trainingId) {
        await this.orm.call(TRAINING_MODEL, "action_join", [[trainingId]]);
        await this.openTraining(trainingId);
    }

    async startTraining() {
        await this.orm.call(TRAINING_MODEL, "action_start", [[this.trainingId]]);
        await this.refreshTraining();
    }

    async leaveTraining() {
        if (this.me && this.me.state !== "finished") {
            await this.orm.call(TRAINING_MODEL, "action_leave", [[this.trainingId]]);
        }
        await this.loadHome();
    }

    async rematch() {
        const trainingId = await this.orm.call(TRAINING_MODEL, "action_rematch", [[this.trainingId]]);
        await this.openTraining(trainingId);
    }

    async copyInviteLink() {
        try {
            await browser.navigator.clipboard.writeText(browser.location.href);
            this.notification.add(_t("Invite link copied: send it to your teammates."), { type: "success" });
        } catch {
            this.notification.add(_t("Could not copy the link, copy the page URL instead."), { type: "warning" });
        }
    }

    openStatAction(xmlId) {
        this.action.doAction(xmlId, {
            additionalContext: { search_default_map_id: this.mapId },
        });
    }

    openMap() {
        this.action.doAction({
            type: "ir.actions.act_window",
            res_model: "eva.map",
            res_id: this.mapId,
            views: [[false, "form"]],
        });
    }

    // ------------------------------------------------------------------
    // Playing
    // ------------------------------------------------------------------

    async startCountdown() {
        this.stopTimers();
        this.state.screen = "countdown";
        this.state.countdown = COUNTDOWN_SECONDS;
        // The countdown only starts once every image is loaded, so that no
        // round's timer runs while its image is still loading.
        const trainingId = this.trainingId;
        await this.waitForImages();
        if (this.state.screen !== "countdown" || this.trainingId !== trainingId || this.countdownTimer) {
            return; // Left (or restarted) meanwhile.
        }
        this.countdownTimer = browser.setInterval(() => {
            this.state.countdown--;
            if (this.state.countdown <= 0) {
                browser.clearInterval(this.countdownTimer);
                this.countdownTimer = null;
                this.nextRound();
            }
        }, 1000);
    }

    async nextRound() {
        this.stopTimers();
        const round = await this.orm.call(PARTICIPANT_MODEL, "get_current_round", [[this.me.id]]);
        if (!round) {
            this.state.screen = "loading";
            await this.refreshTraining();
            return;
        }
        this.state.round = round;
        this.state.answer = "";
        this.state.feedback = null;
        this.state.busy = false;
        this.state.timeLeft = round.time_left;
        this.state.screen = "round";
        this.focusAnswer = true;
        const deadline = Date.now() + round.time_left * 1000;
        this.timer = browser.setInterval(() => {
            this.state.timeLeft = Math.max(0, (deadline - Date.now()) / 1000);
            if (this.state.timeLeft <= 0) {
                this.submitAnswer();
            }
        }, 100);
    }

    onAnswerInput(ev) {
        this.state.answer = ev.target.value;
    }

    onAnswerKeydown(ev) {
        if (ev.key === "Enter") {
            ev.preventDefault();
            ev.stopPropagation();
            this.submitAnswer();
        }
    }

    async submitAnswer() {
        if (this.state.screen !== "round" || this.state.busy) {
            return;
        }
        this.state.busy = true;
        this.stopTimers();
        const result = await this.orm.call(PARTICIPANT_MODEL, "submit_answer", [
            [this.me.id], this.state.round.round_number, this.state.answer,
        ]);
        if (!result) {
            // That round was already answered (e.g. from another tab).
            await this.nextRound();
            return;
        }
        Object.assign(this.me, {
            score: result.score,
            lives_left: result.lives_left,
            answered_count: this.state.round.round_number,
        });
        this.state.feedback = result;
        this.state.screen = "feedback";
        this.feedbackTimeout = browser.setTimeout(
            () => this.continueAfterFeedback(),
            FEEDBACK_DELAY[result.result]
        );
    }

    async continueAfterFeedback() {
        if (this.state.screen !== "feedback") {
            return;
        }
        const { finished } = this.state.feedback;
        this.stopTimers();
        if (finished) {
            this.state.screen = "loading";
            await this.refreshTraining();
        } else {
            await this.nextRound();
        }
    }

    stopTimers() {
        browser.clearInterval(this.timer);
        browser.clearInterval(this.countdownTimer);
        browser.clearTimeout(this.feedbackTimeout);
        browser.clearTimeout(this.pollTimer);
        this.timer = this.countdownTimer = this.feedbackTimeout = this.pollTimer = null;
    }
}

registry.category("actions").add("eva_call_trainer", CallTrainer);
