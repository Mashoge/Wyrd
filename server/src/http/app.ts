import cors from "cors";
import express, { type Express, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { runTurn, type TurnClient, type TurnMeta } from "../ai/loop.js";
import { MUSE_MODEL } from "../ai/client.js";
import { suggestActions } from "../ai/suggest.js";
import { executeTool } from "../ai/tools.js";
import { playerView, type PlayerView } from "../ai/view.js";
import { RULES_VERSION } from "../game/version.js";
import { nearMissMessage } from "../game/distance.js";
import { verify } from "../game/secrets.js";
import { startGame } from "../game/state.js";
import { lossTip } from "../game/tips.js";
import type { GameState, GameStatus, Rng, World } from "../game/types.js";
import { sunkenCrypt } from "../game/worlds/sunkenCrypt.js";
import { transcribeAudio, parseVoiceLanguage, VoiceError } from "../ai/voice.js";
import { SessionStore } from "./sessions.js";
import { buildMap } from "./map.js";

export interface AppDeps {
  store: SessionStore;
  client: TurnClient;
  newRng: () => Rng;
  newSalt: () => string;
  now: () => number;
  voiceFetch?: typeof fetch;
  voiceApiKey?: string;
}

function runMeta(model: string, startedAt: number, now: number, rounds: number, toolCalls: number): TurnMeta {
  return {
    model,
    rounds,
    toolCalls,
    ms: Math.max(0, now - startedAt),
  };
}

const TURNS_PER_MINUTE = 10;
const VOICE_PER_MINUTE = 10;
const GAMES_PER_MINUTE_PER_IP = 5;
const WINDOW_MS = 60 * 1000;
const MAX_TEXT_LENGTH = 500;
const MAX_WAV_BYTES = 1024 * 1024;

function allowedOrigins(): string[] {
  const raw = process.env["WEB_ORIGIN"] ?? "";
  const fromEnv = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const combined = [...fromEnv, "http://localhost:5173"];
  return [...new Set(combined)];
}

function prune(timestamps: number[], nowMs: number): number[] {
  return timestamps.filter((t) => nowMs - t < WINDOW_MS);
}

/** HP of the enemy in the player's current room, for the UI health bar only. Never sent to the AI. */
function enemyHp(state: GameState, world: World): { current: number; max: number } | null {
  const room = state.rooms[state.currentRoomId];
  if (room === undefined || room.enemyId === undefined) return null;
  const foe = state.enemies[room.enemyId];
  const def = world.enemies[room.enemyId];
  if (foe === undefined || def === undefined) return null;
  return { current: Math.max(0, foe.hp), max: def.hp };
}

function sendErr(res: Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.set("trust proxy", 1);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (origin === undefined || origin === null) {
          callback(null, true);
          return;
        }
        if (allowedOrigins().includes(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
    }),
  );

  app.use(express.json({ limit: "10kb" }));

  const gameRngs = new Map<string, Rng>();
  const gameCreationsByIp = new Map<string, number[]>();
  const turnsByGame = new Map<string, number[]>();
  const voiceByGame = new Map<string, number[]>();

  function gameCreationAllowed(ip: string): boolean {
    const nowMs = deps.now();
    const prev = prune(gameCreationsByIp.get(ip) ?? [], nowMs);
    if (prev.length >= GAMES_PER_MINUTE_PER_IP) {
      gameCreationsByIp.set(ip, prev);
      return false;
    }
    prev.push(nowMs);
    gameCreationsByIp.set(ip, prev);
    return true;
  }

  function turnAllowed(gameId: string): boolean {
    const nowMs = deps.now();
    const prev = prune(turnsByGame.get(gameId) ?? [], nowMs);
    if (prev.length >= TURNS_PER_MINUTE) {
      turnsByGame.set(gameId, prev);
      return false;
    }
    prev.push(nowMs);
    turnsByGame.set(gameId, prev);
    return true;
  }

  function voiceAllowed(gameId: string): boolean {
    const nowMs = deps.now();
    const prev = prune(voiceByGame.get(gameId) ?? [], nowMs);
    if (prev.length >= VOICE_PER_MINUTE) {
      voiceByGame.set(gameId, prev);
      return false;
    }
    prev.push(nowMs);
    voiceByGame.set(gameId, prev);
    return true;
  }

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.post("/api/games", async (req: Request, res: Response) => {
    const ip: string = req.ip ?? "unknown";
    if (!gameCreationAllowed(ip)) {
      sendErr(res, 429, "Rate limit exceeded, try again later.");
      return;
    }
    const gameId = randomUUID();
    const rng = deps.newRng();
    const salt = deps.newSalt();
    const state = startGame(sunkenCrypt, gameId, rng, salt);
    const session = {
      state,
      world: sunkenCrypt,
      history: [] as { role: "user" | "assistant"; content: string }[],
    };
    const entry = deps.store.create(gameId, session);
    gameRngs.set(gameId, rng);

    entry.busy = true;
    const startedAt = deps.now();
    const model = deps.client.model ?? MUSE_MODEL;
    try {
      const result = await runTurn(session, "Look around.", { client: deps.client, rng, now: deps.now });
      entry.openingNarration = result.narration;
      entry.openingToolLog = result.toolLog;
      entry.openingMeta = result.meta;
      deps.store.touch(gameId);
      res.status(201).json({
        gameId,
        commitment: state.commitment,
        narration: result.narration,
        toolLog: result.toolLog,
        view: result.view,
        status: result.status,
        suggestions: suggestActions(result.view, sunkenCrypt, state.lastRoomId),
        map: buildMap(state, sunkenCrypt),
        enemyHp: enemyHp(state, sunkenCrypt),
        meta: result.meta,
      });
    } catch {
      const look = executeTool(state, sunkenCrypt, "look", "{}", rng);
      const narration = look.events.join(" ");
      session.history.push(
        { role: "user", content: "Look around." },
        { role: "assistant", content: narration },
      );
      const view: PlayerView = playerView(state, sunkenCrypt);
      const status: GameStatus = state.status;
      entry.openingNarration = narration;
      entry.openingToolLog = [];
      entry.openingMeta = runMeta(model, startedAt, deps.now(), 0, 0);
      deps.store.touch(gameId);
      res.status(201).json({
        gameId,
        commitment: state.commitment,
        narration,
        toolLog: [],
        view,
        status,
        suggestions: suggestActions(view, sunkenCrypt, state.lastRoomId),
        map: buildMap(state, sunkenCrypt),
        enemyHp: enemyHp(state, sunkenCrypt),
        meta: entry.openingMeta,
      });
    } finally {
      entry.busy = false;
    }
  });

  app.post("/api/games/:id/turn", async (req: Request, res: Response) => {
    const gameId = req.params["id"] as string;
    const entry = deps.store.get(gameId);
    if (entry === undefined) {
      sendErr(res, 404, "Game not found.");
      return;
    }
    const body = req.body as { text?: unknown } | undefined;
    const rawText: unknown = body?.text;
    if (typeof rawText !== "string") {
      sendErr(res, 400, "Text is required (1-500 characters).");
      return;
    }
    const text = rawText.trim();
    if (text.length < 1 || text.length > MAX_TEXT_LENGTH) {
      sendErr(res, 400, "Text is required (1-500 characters).");
      return;
    }
    if (entry.busy) {
      sendErr(res, 409, "A turn is already running for this game.");
      return;
    }
    if (!turnAllowed(gameId)) {
      sendErr(res, 429, "Rate limit exceeded, try again later.");
      return;
    }
    let rng = gameRngs.get(gameId);
    if (rng === undefined) {
      rng = deps.newRng();
      gameRngs.set(gameId, rng);
    }
    entry.busy = true;
    try {
      const result = await runTurn(entry.session, text, { client: deps.client, rng, now: deps.now });
      deps.store.touch(gameId);
      res.json({
        narration: result.narration,
        toolLog: result.toolLog,
        view: result.view,
        status: result.status,
        suggestions: suggestActions(result.view, entry.session.world, entry.session.state.lastRoomId),
        map: buildMap(entry.session.state, entry.session.world),
        enemyHp: enemyHp(entry.session.state, entry.session.world),
        meta: result.meta,
      });
    } catch (err) {
      console.error(`[turn ${gameId}] game master call failed:`, err);
      sendErr(res, 502, "The game master is unavailable, try again.");
    } finally {
      entry.busy = false;
    }
  });
  

  app.post(
    "/api/games/:id/voice",
    express.raw({ type: "audio/wav", limit: MAX_WAV_BYTES }),
    async (req: Request, res: Response) => {
      const gameId = req.params["id"] as string;
      const entry = deps.store.get(gameId);
      if (entry === undefined) {
        sendErr(res, 404, "Game not found.");
        return;
      }
      const language = parseVoiceLanguage(req.query["lang"]);
      if (language === null) {
        sendErr(res, 400, "Language must be en or tl.");
        return;
      }
      const audio: unknown = req.body;
      if (!Buffer.isBuffer(audio) || audio.length === 0) {
        sendErr(res, 400, "Send a WAV recording (audio/wav).");
        return;
      }
      if (audio.length > MAX_WAV_BYTES) {
        sendErr(res, 413, "Recording too long — keep it under 30 seconds.");
        return;
      }
      if (!voiceAllowed(gameId)) {
        sendErr(res, 429, "Too many voice clips — wait a moment.");
        return;
      }
      deps.store.touch(gameId);
      try {
        const text = await transcribeAudio({
          audio,
          language,
          apiKey: deps.voiceApiKey ?? process.env["META_API_KEY"],
          ...(deps.voiceFetch !== undefined ? { fetchImpl: deps.voiceFetch } : {}),
        });
        res.json({ text });
      } catch (err) {
        if (err instanceof VoiceError) {
          sendErr(res, 502, err.message);
          return;
        }
        sendErr(res, 502, "Could not transcribe that — try again.");
      }
    },
  );

  app.get("/api/games/:id", (req: Request, res: Response) => {
    const gameId = req.params["id"] as string;
    const entry = deps.store.get(gameId);
    if (entry === undefined) {
      sendErr(res, 404, "Game not found.");
      return;
    }
    deps.store.touch(gameId);
    const { state, world } = entry.session;
    const resumeView = playerView(state, world);
    res.json({
      gameId,
      commitment: state.commitment,
      view: resumeView,
      status: state.status,
      suggestions: suggestActions(resumeView, world, state.lastRoomId),
      openingNarration: entry.openingNarration ?? "",
      openingToolLog: entry.openingToolLog ?? [],
      openingMeta: entry.openingMeta ?? runMeta(deps.client.model ?? MUSE_MODEL, deps.now(), deps.now(), 0, 0),
      map: buildMap(state, world),
      enemyHp: enemyHp(state, world),
    });
  });

  app.get("/api/games/:id/reveal", (req: Request, res: Response) => {
    const gameId = req.params["id"] as string;
    const entry = deps.store.get(gameId);
    if (entry === undefined) {
      sendErr(res, 404, "Game not found.");
      return;
    }
    const { state, world } = entry.session;
    if (state.status === "playing") {
      sendErr(res, 409, "Game is still in progress.");
      return;
    }
    deps.store.touch(gameId);
    const relicRoomName = world.rooms[state.secrets.relicRoomId]?.name;
    const trapRoomName = world.rooms[state.secrets.trap.roomId]?.name;
    res.json({
      rulesVersion: RULES_VERSION,
      secrets: {
        relicRoomId: state.secrets.relicRoomId,
        trap: { roomId: state.secrets.trap.roomId, direction: state.secrets.trap.direction },
      },
      display: {
        relicRoom: relicRoomName ?? state.secrets.relicRoomId,
        trapRoom: trapRoomName ?? state.secrets.trap.roomId,
        trapDirection: state.secrets.trap.direction,
      },
      salt: state.salt,
      commitment: state.commitment,
      verified: verify(state.secrets, state.salt, state.commitment),
      nearMiss: nearMissMessage(state, world),
      tip: state.status === "lost" ? lossTip(state, world) : null,
    });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: () => void) => {
    if (typeof error === "object" && error !== null && "type" in error) {
      const type = (error as { type?: unknown }).type;
      if (type === "entity.too.large") {
        sendErr(res, 400, "Request body too large.");
        return;
      }
    }
    if (error instanceof SyntaxError) {
      sendErr(res, 400, "Invalid JSON body.");
      return;
    }
    throw error;
  });

  return app;
}


