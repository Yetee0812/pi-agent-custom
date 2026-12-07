import type { MemoryRepository } from "./repository.js";
import type { MemoryAccessCheckResult, MemoryAccessScope } from "./types.js";

/**
 * F2: 校验操作者能否访问指定家庭 / 家人 / 事项。
 * 规则：
 * 1. 操作者必须存在，且对 family 有 access
 * 2. 若带 member_id：成员须存在且属于该 family
 * 3. 若带 matter_id：事项须存在，且 family/member 与请求范围一致
 */
export async function checkMemoryAccess(
  repo: MemoryRepository,
  scope: MemoryAccessScope,
): Promise<MemoryAccessCheckResult> {
  const operator = await repo.getOperator(scope.operator_id);
  if (!operator) {
    return {
      allowed: false,
      code: "OPERATOR_NOT_FOUND",
      message: `操作者不存在: ${scope.operator_id}`,
    };
  }

  const family = await repo.getFamily(scope.family_id);
  if (!family) {
    return {
      allowed: false,
      code: "FAMILY_NOT_FOUND",
      message: `家庭不存在: ${scope.family_id}`,
    };
  }

  const okFamily = await repo.hasFamilyAccess(scope.operator_id, scope.family_id);
  if (!okFamily) {
    return {
      allowed: false,
      code: "NO_FAMILY_ACCESS",
      message: `操作者无权访问该家庭`,
    };
  }

  if (scope.member_id) {
    const member = await repo.getMember(scope.member_id);
    if (!member) {
      return {
        allowed: false,
        code: "MEMBER_NOT_FOUND",
        message: `家人不存在: ${scope.member_id}`,
      };
    }
    if (member.family_id !== scope.family_id) {
      return {
        allowed: false,
        code: "MEMBER_FAMILY_MISMATCH",
        message: `家人不属于该家庭`,
      };
    }
  }

  if (scope.matter_id) {
    const matter = await repo.getMatter(scope.matter_id);
    if (!matter) {
      return {
        allowed: false,
        code: "MATTER_NOT_FOUND",
        message: `事项不存在: ${scope.matter_id}`,
      };
    }
    if (matter.family_id !== scope.family_id) {
      return {
        allowed: false,
        code: "MATTER_SCOPE_MISMATCH",
        message: `事项不属于该家庭`,
      };
    }
    if (scope.member_id && matter.member_id !== scope.member_id) {
      return {
        allowed: false,
        code: "MATTER_SCOPE_MISMATCH",
        message: `事项不属于该家人`,
      };
    }
    // 只传 matter + family、未传 member 时，仍要求事项落在该家庭（已校验）
  }

  return { allowed: true };
}
