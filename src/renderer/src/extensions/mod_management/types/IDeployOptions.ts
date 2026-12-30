export interface IDeployOptions {
  manual?: boolean;
  profileId?: string;
  isCollectionPostprocessCall?: boolean;
  /** Reject if deployment is unavailable or incomplete. */
  failOnError?: boolean;
}
