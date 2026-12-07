import { Hono } from "hono";
import { z } from "zod";
import type { MemoryService } from "./service.js";

const OperatorCreateSchema = z.object({
  display_name: z.string().min(1),
});

const FamilyCreateSchema = z.object({
  name: z.string().min(1),
});

const GrantAccessSchema = z.object({
  operator_id: z.string().min(1),
});

const MatterCreateSchema = z.object({
  family_id: z.string().min(1),
  member_id: z.string().min(1),
  title: z.string().min(1),
});

const AccessCheckSchema = z.object({
  operator_id: z.string().min(1),
  family_id: z.string().min(1),
  member_id: z.string().min(1).optional(),
  matter_id: z.string().min(1).optional(),
});

/** F1/F2：记忆服务路由（挂在已鉴权的 /v1 下） */
export function createMemoryRoutes(memory: MemoryService): Hono {
  const app = new Hono();

  // F1 健康检查
  app.get("/health", async (c) => {
    const health = await memory.health();
    const status = health.tables_ok ? 200 : 503;
    return c.json(health, status as never);
  });

  // 范围实体：供权限与后续记忆写入使用（骨架必需）
  app.post("/operators", async (c) => {
    const body = OperatorCreateSchema.parse(await c.req.json());
    const row = await memory.createOperator(body.display_name);
    return c.json(row, 201);
  });

  app.post("/families", async (c) => {
    const body = FamilyCreateSchema.parse(await c.req.json());
    const row = await memory.createFamily(body.name);
    return c.json(row, 201);
  });

  app.post("/families/:familyId/access", async (c) => {
    const body = GrantAccessSchema.parse(await c.req.json());
    await memory.grantFamilyAccess(body.operator_id, c.req.param("familyId"));
    return c.json({ ok: true }, 201);
  });

  app.post("/matters", async (c) => {
    const body = MatterCreateSchema.parse(await c.req.json());
    const row = await memory.createMatter(body.family_id, body.member_id, body.title);
    return c.json(row, 201);
  });

  // F2 权限校验
  app.post("/access/check", async (c) => {
    const body = AccessCheckSchema.parse(await c.req.json());
    const result = await memory.checkAccess(body);
    if (result.allowed) {
      return c.json({ allowed: true });
    }
    return c.json(
      {
        allowed: false,
        error: { code: result.code, message: result.message },
      },
      403,
    );
  });

  return app;
}
