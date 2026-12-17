import type { AssignmentTarget } from "./types.js";

interface GraphAssignmentTarget {
  "@odata.type": string;
  groupId?: string;
  deviceAndAppManagementAssignmentFilterId?: string | null;
  deviceAndAppManagementAssignmentFilterType?: string | null;
}

interface GraphAssignment {
  target: GraphAssignmentTarget;
}

/** RBAC scope tags, not a deployment target — filtered out, not mapped. */
const SCOPE_TAG_TARGET = "#microsoft.graph.scopeTagGroupAssignmentTarget";

export function mapAssignmentTargets(assignments: GraphAssignment[] = []): AssignmentTarget[] {
  return assignments
    .filter(({ target }) => target["@odata.type"] !== SCOPE_TAG_TARGET)
    .map(({ target }) => {
      // Graph reports "no filter" as a null id or as type "none", depending on the resource.
      const id = target.deviceAndAppManagementAssignmentFilterId;
      const mode = target.deviceAndAppManagementAssignmentFilterType;
      const filtered = id && mode !== "none" ? { filtered: true, ...(mode === "include" || mode === "exclude" ? { filter: { id, mode } as const } : {}) } : {};
      switch (target["@odata.type"]) {
        case "#microsoft.graph.allDevicesAssignmentTarget":
          return { kind: "allDevices", ...filtered };
        case "#microsoft.graph.allLicensedUsersAssignmentTarget":
          return { kind: "allLicensedUsers", ...filtered };
        case "#microsoft.graph.exclusionGroupAssignmentTarget":
          return { kind: "group", groupId: target.groupId ?? "", excluded: true, ...filtered };
        case "#microsoft.graph.groupAssignmentTarget":
        default:
          return { kind: "group", groupId: target.groupId ?? "", excluded: false, ...filtered };
      }
    });
}

/** A set of assignments counts as deployed if it targets anything beyond pure exclusions. */
export function isDeployed(assignments: AssignmentTarget[]): boolean {
  return assignments.some((a) => a.kind !== "group" || !a.excluded);
}
