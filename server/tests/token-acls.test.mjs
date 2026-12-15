import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenGlobalACLs } from "../server/internal/acls/token-acls.ts";

test("system tokens match namespaced task permissions without user grants", () => {
  const permissions = tokenGlobalACLs({
    mode: "System",
    userId: null,
    acls: ["task:read", "game:read"],
  });
  assert.ok(permissions.includes("system:game:read"));
  assert.ok(!permissions.includes("user:game:read"));
  assert.ok(!permissions.includes("system:game:delete"));
});

test("user and client tokens cannot acquire system permissions", () => {
  for (const mode of ["User", "Client"]) {
    assert.deepEqual(
      tokenGlobalACLs({
        mode,
        userId: "user",
        acls: ["task:read", "system:game:read"],
      }),
      ["user:task:read", "user:system:game:read"],
    );
    assert.deepEqual(
      tokenGlobalACLs({ mode, userId: null, acls: ["read"] }),
      [],
    );
  }
  assert.deepEqual(
    tokenGlobalACLs({ mode: "Unknown", userId: "user", acls: ["read"] }),
    [],
  );
});
