import { installWake } from "./wake.mjs";
const request =
  /^opensky:(view:)?(?:steer:(0|[1-9][0-9]{0,15}):)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The request marker can only add denials. Harness retains all approval decisions.
export function apply(ctx) {
  installWake(ctx);
  ctx.inject(["tools", "agents"], (scope) => {
    const turns = new WeakMap();
    scope.on("agent/inbox/claimed", ({ agent, message, turn }) => {
      const { source } = message;
      if (source?.kind !== "user" || typeof source.rpcId !== "string") return;
      const match = request.exec(source.rpcId);
      if (!match) return;
      const previous = turns.get(agent);
      // The turn can finish while an interruption is in transit. Refuse all
      // tools in the late turn, even when it has more than one submission.
      const stale =
        (match[2] !== undefined && Number(match[2]) !== turn) ||
        (previous?.turn === turn && previous.stale);
      const view = !!match[1] || (previous?.turn === turn && previous.view);
      turns.set(agent, { turn, stale, view });
    });

    scope.tools.guard((exec) => {
      const marker = turns.get(exec.agent);
      if (!marker) return;
      const boundary = scope.agents.turnBoundaryOf(exec.agent.session);
      if (
        boundary.openTurnStartSeq === null ||
        boundary.lastTurn !== marker.turn
      )
        return;
      if (marker.view)
        return "Opensky window sharing is read-only. No tools are allowed.";
      if (marker.stale)
        return "Opensky: the interrupted turn has ended. Ask the user to review the instruction.";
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
