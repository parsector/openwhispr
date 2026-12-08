import type { Workspace, WorkspaceInvitation } from "../types/electron";

export type PeopleField = number | "loading" | "failed" | null;

export interface PeopleCount {
  members: PeopleField;
  invitations: PeopleField;
}

type WorkspaceListCounts = Pick<Workspace, "member_count" | "invitation_count">;

export function workspacePeopleCounts(
  workspace: WorkspaceListCounts,
  fallback: PeopleCount | null
): PeopleCount {
  return {
    members: workspace.member_count ?? fallback?.members ?? null,
    invitations: workspace.invitation_count ?? fallback?.invitations ?? null,
  };
}

export function countLiveInvitations(
  invitations: Array<Pick<WorkspaceInvitation, "accepted_at" | "revoked_at" | "expires_at">>,
  now: number
): number {
  return invitations.filter(
    (invitation) =>
      !invitation.accepted_at && !invitation.revoked_at && Date.parse(invitation.expires_at) > now
  ).length;
}
