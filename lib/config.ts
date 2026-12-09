/**
 * All tunable settings for the MalaysianMotoring stack live here.
 *
 * Defaults are deliberately small, because traffic and budget are not known yet.
 * Change a value here and run `npx cdk diff` to see what it would change.
 */
export interface SiteConfig {
  /** Name used for the CloudFormation stack and resource tags. */
  readonly stackName: string;

  /** AWS account and region to deploy into. Leave account undefined to use the CLI's default account. */
  readonly account?: string;
  readonly region: string;

  /** The host WordPress is served on in production, and the path WordPress is installed under. */
  readonly primaryHost: string;
  readonly wordpressPath: string;

  /**
   * Host names attached to CloudFront. Empty means only the *.cloudfront.net name,
   * which is enough for a first test. Add the staging name first, the real names at cutover.
   * Needs certificateArn (a certificate in us-east-1 covering every name).
   */
  readonly domainNames: string[];
  readonly certificateArn?: string;

  /** A bare domain that CloudFront should 301 to primaryHost (only if it is listed in domainNames). */
  readonly apexHost?: string;

  /** Create a DNS-validated ACM certificate in us-east-1 for these names (separate small stack). */
  readonly createCertificateFor?: string[];

  /** Web server. */
  readonly instanceType: string;
  readonly rootVolumeGiB: number;
  readonly phpVersion: string;
  /** Pin the Ubuntu AMI in cdk.context.json so a new AMI release never replaces the server by surprise. */
  readonly ubuntuRelease: string;

  /** Database (RDS MySQL). */
  readonly dbInstanceType: string;
  readonly dbAllocatedStorageGiB: number;
  readonly dbMaxAllocatedStorageGiB: number;
  readonly dbMultiAz: boolean;
  readonly dbBackupRetentionDays: number;

  /** Serve /web/wp-content/uploads/* from S3 instead of the server's disk. Off until media is offloaded. */
  readonly uploadsOnS3: boolean;

  /** CloudFront price class: 100 = NA/EU only, 200 adds Asia incl. Malaysia, ALL = everywhere. */
  readonly priceClass: '100' | '200' | 'ALL';

  /** Seconds CloudFront keeps a page for anonymous visitors when the origin does not say otherwise. */
  readonly pageCacheSeconds: number;

  /** Daily server backups (AWS Backup), kept this many days. */
  readonly serverBackupRetentionDays: number;

  /** Email that receives alarm notifications. Leave undefined to create the topic without a subscriber. */
  readonly alarmEmail?: string;

  /**
   * ID of the managed prefix list "com.amazonaws.global.cloudfront.origin-facing" in the region.
   * Leave undefined to look it up at synth time (needs AWS credentials).
   */
  readonly cloudFrontPrefixListId?: string;
}

export const config: SiteConfig = {
  stackName: 'MalaysianMotoring',

  account: process.env.CDK_DEFAULT_ACCOUNT,
  // Malaysia region. Change to 'ap-southeast-1' (Singapore) if preferred.
  region: 'ap-southeast-5',

  primaryHost: 'www.malaysianmotoring.com',
  wordpressPath: '/web',

  // Staging first, e.g. ['staging.malaysianmotoring.com'];
  // at cutover: ['www.malaysianmotoring.com', 'malaysianmotoring.com'].
  domainNames: [],
  certificateArn: undefined,
  apexHost: 'malaysianmotoring.com',
  createCertificateFor: undefined,

  instanceType: 't4g.small',
  rootVolumeGiB: 30,
  phpVersion: '8.4',
  ubuntuRelease: '24.04',

  dbInstanceType: 't4g.micro',
  dbAllocatedStorageGiB: 20,
  dbMaxAllocatedStorageGiB: 100,
  dbMultiAz: false,
  dbBackupRetentionDays: 7,

  uploadsOnS3: false,
  priceClass: '200',
  pageCacheSeconds: 300,
  serverBackupRetentionDays: 14,
  alarmEmail: undefined,
  cloudFrontPrefixListId: undefined,
};
