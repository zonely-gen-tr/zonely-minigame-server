import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { io } from "socket.io-client";

const VERSION = "1.0.0";
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = resolveConfigPath();
const MAX_OUTPUT_LINE = 4000;

let config = null;
let socket = null;
let child = null;
let processStatus = "stopped";
let processStartedAt = 0;
let stopping = false;
let lastCpu = process.cpuUsage();
let lastCpuAt = process.hrtime.bigint();
let lastPlayerCount = 0;
let statusTimer = null;

function resolveConfigPath() {
  const envPath = String(process.env.ZONELY_CONFIG || "").trim();
  if (envPath) return path.resolve(envPath);

  const index = process.argv.indexOf("--config");
  if (index >= 0 && process.argv[index + 1]) {
    return path.resolve(String(process.argv[index + 1]));
  }

  return path.join(ROOT, "config.json");
}

function fail(message) {
  console.error(`[Zonely] ${redact(message)}`);
  process.exit(1);
}

function redact(value) {
  let text = String(value ?? "");
  const secret = String(config?.connection_key || "");
  if (secret) text = text.split(secret).join("[GİZLENDİ]");
  return text.replace(/zca_[a-zA-Z0-9._:-]{12,}/g, "zca_[GİZLENDİ]");
}

function log(level, message) {
  const line = `[Zonely] ${redact(message)}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

function cleanText(value, max = MAX_OUTPUT_LINE) {
  return redact(String(value || ""))
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u0000/g, "")
    .slice(0, max);
}

function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    const example = path.join(ROOT, "config.example.json");
    if (CONFIG_PATH === path.join(ROOT, "config.json") && fs.existsSync(example)) {
      fs.copyFileSync(example, CONFIG_PATH);
      try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
      fail("config.json oluşturuldu. Paneldeki bağlantı JSON'unu dosyaya yapıştırıp yeniden başlatın.");
    }
    fail(`Bağlantı dosyası bulunamadı: ${CONFIG_PATH}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch (error) {
    fail(`Bağlantı dosyası okunamadı: ${error.message}`);
  }

  const gateway = new URL(String(parsed.gateway_url || ""));
  const localHost = ["localhost", "127.0.0.1", "::1"].includes(gateway.hostname);
  if (gateway.protocol !== "https:" && !(localHost && gateway.protocol === "http:")) {
    fail("gateway_url HTTPS olmalıdır. Yalnız localhost için HTTP kullanılabilir.");
  }

  const siteKey = String(parsed.site_key || "").trim().toLowerCase();
  const agentId = String(parsed.agent_id || "").trim().toLowerCase();
  const instanceId = String(parsed.instance_id || agentId).trim();
  const connectionKey = String(parsed.connection_key || parsed.token || "").trim();
  const minigameId = Number(parsed.minigame_id || 0);

  if (!/^[a-z0-9._-]{3,190}$/.test(siteKey)) fail("site_key geçersiz.");
  if (!/^[a-z0-9._-]{6,100}$/.test(agentId)) fail("agent_id geçersiz.");
  if (!/^[a-zA-Z0-9._:-]{1,190}$/.test(instanceId)) fail("instance_id geçersiz.");
  if (!Number.isInteger(minigameId) || minigameId <= 0) fail("minigame_id geçersiz.");
  if (connectionKey.length < 32 || connectionKey.length > 512) fail("connection_key eksik veya geçersiz.");

  const processConfig = parsed.process && typeof parsed.process === "object" ? parsed.process : {};
  const env = processConfig.env && typeof processConfig.env === "object" ? processConfig.env : {};
  for (const key of Object.keys(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) fail(`Geçersiz ortam değişkeni adı: ${key}`);
  }

  return {
    gateway_url: gateway.toString().replace(/\/+$/, ""),
    site_key: siteKey,
    minigame_id: minigameId,
    agent_id: agentId,
    instance_id: instanceId,
    connection_key: connectionKey,
    label: cleanText(parsed.label || "Zonely Minigame Server", 120),
    platform_target: String(parsed.platform_target || "auto").toLowerCase(),
    mode: String(parsed.mode || "process").toLowerCase() === "game-server" ? "game-server" : "process",
    receive_state: parsed.receive_state === true,
    auto_start: parsed.auto_start === true,
    process: {
      command: String(processConfig.command || "").trim(),
      args: Array.isArray(processConfig.args) ? processConfig.args.map(String) : [],
      cwd: String(processConfig.cwd || ".").trim() || ".",
      env,
    },
  };
}

function platformName() {
  if (process.platform === "win32") return "win32";
  if (process.platform === "linux") return "linux";
  return cleanText(process.platform, 80) || "unknown";
}

function processSpec() {
  const cwd = path.isAbsolute(config.process.cwd)
    ? config.process.cwd
    : path.resolve(ROOT, config.process.cwd);

  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`Süreç çalışma dizini bulunamadı: ${cwd}`);
  }

  const env = { ...process.env };
  for (const [key, value] of Object.entries(config.process.env)) env[key] = String(value);

  return {
    command: config.process.command,
    args: config.process.args,
    cwd,
    env,
  };
}

function diskMetrics(cwd) {
  try {
    const stat = fs.statfsSync(cwd);
    const blockSize = Number(stat.bsize || stat.frsize || 0);
    const total = Number(stat.blocks || 0) * blockSize;
    const free = Number(stat.bavail ?? stat.bfree ?? 0) * blockSize;
    const used = Math.max(0, total - free);
    return {
      disk_used_mb: Math.round(used / 1024 / 1024),
      disk_total_mb: Math.round(total / 1024 / 1024),
    };
  } catch {
    return {};
  }
}

function currentMetrics() {
  const now = process.hrtime.bigint();
  const elapsedUs = Math.max(1, Number(now - lastCpuAt) / 1000);
  const cpuDiff = process.cpuUsage(lastCpu);
  const cores = Math.max(1, os.cpus().length);
  const cpuPercent = Math.min(100, ((cpuDiff.user + cpuDiff.system) / elapsedUs) * 100 / cores);
  lastCpu = process.cpuUsage();
  lastCpuAt = now;

  const totalMb = Math.round(os.totalmem() / 1024 / 1024);
  const usedMb = Math.round((os.totalmem() - os.freemem()) / 1024 / 1024);
  let cwd = ROOT;
  try { cwd = processSpec().cwd; } catch {}

  return {
    cpu_percent: Number(cpuPercent.toFixed(2)),
    cpu_cores: cores,
    memory_used_mb: usedMb,
    memory_total_mb: totalMb,
    ...diskMetrics(cwd),
    player_count: Math.max(0, Number(lastPlayerCount || 0)),
    uptime_seconds: processStartedAt
      ? Math.max(0, Math.floor((Date.now() - processStartedAt) / 1000))
      : 0,
  };
}

function emitStatus(message = "") {
  if (!socket?.connected) return;
  socket.emit("agent:status", {
    connection_status: "online",
    process_status: processStatus,
    process_pid: child?.pid || 0,
    message: cleanText(message, 500),
    instance_id: config.instance_id,
    metrics: currentMetrics(),
  });
}

function emitOutput(stream, line) {
  const clean = cleanText(line).trimEnd();
  if (!clean) return;
  if (stream === "stderr") console.error(clean);
  else console.log(clean);

  if (socket?.connected) {
    socket.emit("agent:output", {
      stream: stream === "stderr" ? "stderr" : "stdout",
      line: clean,
      process_pid: child?.pid || 0,
    });
  }
}

function dispatchFromChild(packet) {
  if (!socket?.connected || config.mode !== "game-server") return false;
  if (!packet || typeof packet !== "object") return false;

  const type = String(packet.type || "").toLowerCase();
  if (!["dispatch", "agent:dispatch"].includes(type)) return false;

  const payload = packet.payload && typeof packet.payload === "object" ? packet.payload : {};
  socket.emit("agent:dispatch", payload, result => {
    if (!result?.ok) emitOutput("stderr", `Oyun olayı gönderilemedi: ${result?.error || "bilinmeyen hata"}`);
  });
  return true;
}

function attachLines(stream, type) {
  if (!stream) return;
  const reader = readline.createInterface({ input: stream });
  reader.on("line", line => {
    const text = String(line || "");
    if (config.mode === "game-server" && text.trimStart().startsWith("{")) {
      try {
        const packet = JSON.parse(text);
        if (dispatchFromChild(packet)) return;
        if (String(packet?.type || "").toLowerCase() === "status") {
          if (Number.isFinite(Number(packet.player_count))) lastPlayerCount = Math.max(0, Number(packet.player_count));
        }
      } catch {}
    }
    emitOutput(type, text);
  });
}

function startProcess() {
  if (child && !child.killed) {
    emitStatus("Minigame süreci zaten çalışıyor.");
    return;
  }

  if (!config.process.command) {
    processStatus = "error";
    emitStatus("config.json içindeki process.command boş.");
    emitOutput("stderr", "Başlatılacak komut tanımlı değil.");
    return;
  }

  try {
    const spec = processSpec();
    processStatus = "starting";
    emitStatus("Minigame süreci başlatılıyor.");

    child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    processStartedAt = Date.now();
    stopping = false;
    attachLines(child.stdout, "stdout");
    attachLines(child.stderr, "stderr");

    child.once("spawn", () => {
      processStatus = "running";
      emitStatus("Minigame süreci çalışıyor.");
    });

    child.once("error", error => {
      processStatus = "error";
      emitOutput("stderr", `Süreç başlatılamadı: ${error.message}`);
      emitStatus(error.message);
      child = null;
    });

    child.once("exit", (code, signal) => {
      const expected = stopping;
      processStatus = expected || code === 0 ? "stopped" : "error";
      emitOutput(code === 0 || expected ? "stdout" : "stderr", `Süreç kapandı. kod=${code ?? "-"} sinyal=${signal ?? "-"}`);
      child = null;
      stopping = false;
      if (!expected) processStartedAt = 0;
      emitStatus(expected ? "Minigame süreci durduruldu." : "Minigame süreci kapandı.");
    });
  } catch (error) {
    child = null;
    processStatus = "error";
    emitOutput("stderr", `Başlatma hatası: ${error.message}`);
    emitStatus(error.message);
  }
}

function stopWindowsProcess(pid) {
  return new Promise(resolve => execFile("taskkill", ["/PID", String(pid), "/T", "/F"], () => resolve()));
}

async function stopProcess() {
  if (!child || child.killed) {
    child = null;
    processStatus = "stopped";
    processStartedAt = 0;
    emitStatus("Minigame süreci zaten kapalı.");
    return;
  }

  stopping = true;
  processStatus = "stopping";
  emitStatus("Minigame süreci durduruluyor.");
  const pid = child.pid;

  if (process.platform === "win32") {
    await stopWindowsProcess(pid);
    return;
  }

  try { child.kill("SIGTERM"); } catch {}
  setTimeout(() => {
    if (child && child.pid === pid && !child.killed) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }, 5000).unref();
}

async function restartProcess() {
  await stopProcess();
  const deadline = Date.now() + 7000;
  while (child && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 150));
  startProcess();
}

function refreshPlayers() {
  if (!socket?.connected || config.mode !== "game-server") return;
  socket.emit("agent:players:get", { instance_id: config.instance_id }, result => {
    if (result?.ok && Array.isArray(result.players)) lastPlayerCount = result.players.length;
  });
}

function connect() {
  socket = io(`${config.gateway_url}/console-agent`, {
    path: "/socket.io",
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10000,
    timeout: 15000,
    auth: {
      site_key: config.site_key,
      minigame_id: config.minigame_id,
      agent_id: config.agent_id,
      token: config.connection_key,
      label: config.label,
      platform: platformName(),
      hostname: os.hostname(),
      version: VERSION,
      instance_id: config.instance_id,
      mode: config.mode,
      receive_state: config.receive_state,
    },
  });

  socket.on("connect", () => {
    log("info", `Gateway bağlantısı kuruldu: ${socket.id}`);
    emitStatus("Zonely Public Server bağlantısı kuruldu.");
  });

  socket.on("connect_error", error => log("error", `Bağlantı hatası: ${error.message}`));
  socket.on("disconnect", reason => log("warn", `Gateway bağlantısı kapandı: ${reason}`));

  socket.on("agent:ready", packet => {
    log("info", `Sunucu instanceı kaydedildi. build=${packet?.build || "-"}`);
    emitStatus("Sunucu hazır. Oyuncular bekleniyor.");
    if (config.auto_start && !child) startProcess();
  });

  socket.on("agent:control", async packet => {
    const action = String(packet?.action || "").toLowerCase();
    if (action === "start") startProcess();
    else if (action === "stop") await stopProcess();
    else if (action === "restart") await restartProcess();
    else if (action === "status") emitStatus("Durum güncellendi.");
  });

  socket.on("agent:stdin", packet => {
    const text = cleanText(packet?.text || "", 1000);
    if (!text) return;
    if (!child?.stdin?.writable) {
      emitOutput("stderr", "Konsol girdisi gönderilemedi: süreç çalışmıyor.");
      return;
    }
    child.stdin.write(text.endsWith("\n") ? text : `${text}\n`);
  });

  socket.on("game:input", packet => {
    if (config.mode !== "game-server" || !child?.stdin?.writable) return;
    child.stdin.write(`${JSON.stringify({ type: "game:input", packet })}\n`);
  });

  statusTimer = setInterval(() => {
    refreshPlayers();
    emitStatus();
  }, 5000);
  statusTimer.unref();
}

async function shutdown(signal) {
  log("info", `${signal} alındı, kapatılıyor.`);
  if (statusTimer) clearInterval(statusTimer);
  try { await stopProcess(); } catch {}
  try { socket?.close(); } catch {}
  setTimeout(() => process.exit(0), 300).unref();
}

config = readConfig();
log("info", `Minigame Server v${VERSION} hazırlanıyor...`);
log("info", "Bağlantı ayarları doğrulandı.");
connect();

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", error => emitOutput("stderr", `Beklenmeyen hata: ${error.stack || error.message}`));
process.on("unhandledRejection", error => emitOutput("stderr", `Promise hatası: ${error?.stack || error}`));
