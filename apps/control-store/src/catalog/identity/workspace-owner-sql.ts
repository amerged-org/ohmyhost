/** Organization id (?1) and WorkOS user id (?2) must still have an active org-wide Owner grant. */
export const ACTIVE_WORKSPACE_OWNER = `EXISTS (SELECT 1 FROM organizations o JOIN organization_memberships m ON m.organization_id=o.organization_id
 JOIN local_authorization_grants g ON g.organization_id=o.organization_id AND g.principal_kind='user' AND g.principal_id='user:' || m.workos_user_id
 WHERE o.organization_id=?1 AND m.workos_user_id=?2 AND o.state='active' AND m.state='active' AND m.role IN ('admin','owner')
   AND g.role='owner' AND g.project_id IS NULL AND g.environment_id IS NULL AND g.revoked_at IS NULL AND g.ownership_version IS NULL AND g.billing_epoch_id IS NULL)`;
