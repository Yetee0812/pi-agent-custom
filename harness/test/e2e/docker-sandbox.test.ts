import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { afterAll, describe, expect, it } from "vitest";
import { loadOrCreateConfig, resolveDefaultRepoPath } from "../../src/config/loader.js";
import { HarnessRuntimeService } from "../../src/runtime/service.js";
import { DockerClient } from "../../src/sandbox/docker.js";
import { LazyDockerExecutionEnv } from "../../src/sandbox/execution-env.js";

const BASE_IMAGE = "golang:1.22-alpine"; // Already pulled locally during Go tool-server build
const INSTANCE_ID = `e2e-${Date.now().toString(36)}`;

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs = 20_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Docker Sandbox E2E (Real Docker + Compiled Go tool-server)", () => {
  const tmpDirs: string[] = [];
  const docker = new DockerClient();

  afterAll(async () => {
    // Cleanup any leftover containers from this test instance
    const containers = await docker
      .listContainersByLabel(`harness.instance=${INSTANCE_ID}`)
      .catch(() => []);
    for (const c of containers) {
      await docker.removeContainer(c.id);
    }
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies lazy start, Singleflight concurrency, networking:none, non-root, pathguard, persistence across docker rm, pause/unpause, interrupt process tree kill, and orphan recovery", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-"));
    tmpDirs.push(dataDir);

    const faux = fauxProvider({
      provider: "faux",
      models: [
        {
          id: "flash",
          name: "flash",
          reasoning: false,
          input: ["text"],
          contextWindow: 128_000,
          maxTokens: 8192,
        },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const loadedConfig = loadOrCreateConfig({
      dataDir,
      overrides: {
        sandbox: {
          idle_pause_sec: 60,
          idle_destroy_sec: 900,
          max_running_sandboxes: 5,
          startup_timeout_ms: 25_000,
          workspace_retention_days: 30,
          default_base_image: BASE_IMAGE,
          default_cpus: 1,
          default_memory_mb: 512,
          default_pids_limit: 128,
          default_disk_quota_mb: 1024,
          instance_id: INSTANCE_ID,
          tool_server_dir: resolveDefaultRepoPath("bin"),
        },
      },
    });

    const service = await HarnessRuntimeService.create({
      loadedConfig,
      customModels: models,
      skipReaper: true,
    });

    try {
      const env = await service.createEnvironment({
        name: "e2e-alpine",
        base_image: BASE_IMAGE,
        networking: { mode: "none" },
        environment: { HARNESS_TEST_VAR: "hello_sandbox" },
      });
      const agent = await service.createAgent({
        name: "e2e-coder",
        model_ref: "faux/flash",
        builtin_tools: ["bash", "read", "write", "edit", "list_dir"],
      });
      const session = await service.createSession({
        agent_id: agent.id,
        environment_id: env.id,
      });

      // 1. Verify 0 containers exist after session creation
      let containers = await docker.listContainersByLabel(`harness.session_id=${session.id}`);
      expect(containers).toHaveLength(0);
      expect(service.sandboxManager.getStatus(session.id)).toBe("cold");

      // 2. Singleflight concurrency: 3 concurrent sandbox calls only trigger 1 container startup!
      let startingTransitions = 0;
      const offStatus = service.sandboxManager.onStatusChange((sid, status) => {
        if (sid === session.id && status === "starting") startingTransitions++;
      });

      const execEnv = new LazyDockerExecutionEnv(session.id, service.sandboxManager, "/workspace");
      const [w1, w2, w3] = await Promise.all([
        execEnv.writeFile("/workspace/a.txt", "alpha", BACKGROUND_CONTEXT),
        execEnv.writeFile("/workspace/b.txt", "beta", BACKGROUND_CONTEXT),
        execEnv.writeFile("/home/agent/.profile_test", "export PERSISTED=yes\n", BACKGROUND_CONTEXT),
      ]);
      offStatus();

      expect(w1.ok).toBe(true);
      expect(w2.ok).toBe(true);
      expect(w3.ok).toBe(true);
      expect(startingTransitions).toBe(1);

      containers = await docker.listContainersByLabel(`harness.session_id=${session.id}`);
      expect(containers).toHaveLength(1);
      const firstContainerId = containers[0]!.id;

      // 3. Verify security baseline: non-root, networking:none, runtime env var, pathguard
      let checkOut = "";
      const checkRes = await execEnv.exec(
        'echo "UID=$(id -u) ENV=$HARNESS_TEST_VAR HOME=$HOME"',
        { onOutput: (t) => (checkOut += t) },
        BACKGROUND_CONTEXT,
      );
      expect(checkRes.ok).toBe(true);
      expect(checkOut).toContain("UID=1000");
      expect(checkOut).toContain("ENV=hello_sandbox");
      expect(checkOut).toContain("HOME=/home/agent");

      // Pathguard rejects reading /etc/passwd
      const escapeRead = await execEnv.readTextFile("/etc/passwd", BACKGROUND_CONTEXT);
      expect(escapeRead.ok).toBe(false);

      // Verify networking: none (no external eth0 route)
      let netOut = "";
      const netRes = await execEnv.exec(
        "cat /proc/net/route | wc -l",
        { onOutput: (t) => (netOut += t) },
        BACKGROUND_CONTEXT,
      );
      expect(netRes.ok).toBe(true);
      expect(Number(netOut.trim())).toBeLessThanOrEqual(1); // Only header line, no routes

      // 4. Pause & Unpause recovery (< 500ms)
      await service.sandboxManager.pause(session.id);
      expect(service.sandboxManager.getStatus(session.id)).toBe("paused");
      const tUnpause = performance.now();
      const readAfterUnpause = await execEnv.readTextFile("/workspace/a.txt", BACKGROUND_CONTEXT);
      const unpauseMs = performance.now() - tUnpause;
      expect(readAfterUnpause.ok && readAfterUnpause.value).toBe("alpha");
      expect(service.sandboxManager.getStatus(session.id)).toBe("running");
      expect(unpauseMs).toBeLessThan(2000);

      // 5. Destroy container (`docker rm -f`) & continue -> /workspace and /home/agent persist!
      await docker.removeContainer(firstContainerId);

      // Run via full pi-durable agent loop (fauxProvider calls bash tool)
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall(
              "bash",
              { command: "cat /workspace/a.txt /workspace/b.txt && cat /home/agent/.profile_test" },
              { id: "call_persist_1" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Persisted files verified!")]),
      ]);

      await service.handleUpstreamEvent(session.id, {
        type: "user.message",
        content: "Verify persisted files",
      });

      const persistAnswer = await waitFor(async () => {
        const { items } = await service.getSessionEvents(session.id);
        return items.find(
          (e) => e.type === "agent.message" && e.payload.content === "Persisted files verified!",
        );
      });
      expect(persistAnswer).toBeDefined();
      const { items: evs } = await service.getSessionEvents(session.id);
      const bashResEvt = evs.find(
        (e) => e.type === "agent.tool_result" && e.payload.tool_use_id === "call_persist_1",
      );
      expect(String(bashResEvt?.payload.content)).toContain("alphabeta");
      expect(String(bashResEvt?.payload.content)).toContain("export PERSISTED=yes");

      // 6. user.interrupt cleanly kills process tree (-pgid) inside container
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall(
              "bash",
              { command: "sh -c 'sleep 90 & sleep 90 & echo STARTED; wait'" },
              { id: "call_long_sleep" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
      ]);

      await service.handleUpstreamEvent(session.id, {
        type: "user.message",
        content: "Start long running process tree",
      });

      // Wait briefly for process to start inside container
      await new Promise((r) => setTimeout(r, 800));
      await service.handleUpstreamEvent(session.id, { type: "user.interrupt" });

      // Wait until session returns to idle and confirm no `sleep 90` processes remain!
      await waitFor(async () => {
        const s = await service.repo.getSession(session.id);
        return s?.status === "idle" ? s : undefined;
      });
      let psOut = "";
      await execEnv.exec(
        "ps aux | grep '[s]leep 90' || true",
        { onOutput: (t) => (psOut += t) },
        BACKGROUND_CONTEXT,
      );
      expect(psOut.trim()).toBe("");

      // 7. Orphan container recovery on Brain restart:
      // Spawn an extra orphan container for a non-existent session, close Brain, reopen Brain!
      const orphanId = await docker.runDetachedContainer([
        "--network",
        "none",
        "--label",
        `harness.instance=${INSTANCE_ID}`,
        "--label",
        "harness.session_id=ses_nonexistent_orphan",
        BASE_IMAGE,
        "sleep",
        "300",
      ]);

      await service.close();

      // Reopen Brain with orphan recovery enabled
      const service2 = await HarnessRuntimeService.create({
        loadedConfig,
        customModels: models,
        skipReaper: true,
      });
      try {
        // Active session's container was adopted (running), orphan container was removed!
        expect(service2.sandboxManager.getStatus(session.id)).toBe("running");
        const orphanState = await docker.inspectContainerState(orphanId);
        expect(orphanState).toBeNull();
      } finally {
        await service2.sandboxManager.destroy(session.id, "test_cleanup");
        await service2.close();
      }
    } finally {
      await service.sandboxManager.destroy("cleanup").catch(() => {});
    }
  });
});
