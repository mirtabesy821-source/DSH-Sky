const request =
  /^opensky:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The request marker can only add denials. Harness retains all approval decisions.
export function apply(ctx) {
  ctx.inject(["tools", "agents"], (scope) => {
    const turns = new WeakMap();
    scope.on("agent/inbox/claimed", ({ agent, message, turn }) => {
      const { source } = message;
      if (
        source?.kind === "user" &&
        typeof source.rpcId === "string" &&
        request.test(source.rpcId)
      )
        turns.set(agent, turn);
    });

    scope.tools.guard((exec) => {
      const turn = turns.get(exec.agent);
      if (turn === undefined) return;
      const boundary = scope.agents.turnBoundaryOf(exec.agent.session);
      if (boundary.openTurnStartSeq === null || boundary.lastTurn !== turn)
        return;
      if (exec.name === "skill" && exec.arguments?.name === "computer-use")
        return;
      if (exec.name === "cua" && exec.parent) return;
      // CUA runs code under the session's existing sandbox. Do not widen it.
      if (exec.name === "cua_run_code") {
        if (
          exec.arguments?.sandbox_permissions !== undefined ||
          exec.arguments?.justification !== undefined
        )
          return "Opensky desktop tasks cannot request a wider sandbox.";
        return;
      }
      return "Opensky desktop tasks can only use Computer Use.";
    });
  });
}
