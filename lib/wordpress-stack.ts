import * as fs from 'fs';
import * as path from 'path';
import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { SiteConfig } from './config';

export interface WordPressStackProps extends StackProps {
  readonly config: SiteConfig;
}

const ASSETS = path.join(__dirname, '..', 'assets');

function fill(template: string, values: Record<string, string>): string {
  return Object.entries(values).reduce((out, [key, value]) => out.split(`__${key}__`).join(value), template);
}

/**
 * MalaysianMotoring WordPress:
 *   CloudFront -> one EC2 web server (Nginx + PHP-FPM) -> RDS MySQL 8.4
 *   plus an S3 bucket for migration files and, later, offloaded media.
 *
 * Built so that moving to an ALB + Auto Scaling group later only changes the web tier:
 * the database is already separate and uploads can move to S3 (config.uploadsOnS3).
 */
export class WordPressStack extends Stack {
  constructor(scope: Construct, id: string, props: WordPressStackProps) {
    super(scope, id, props);
    const cfg = props.config;
    const wp = cfg.wordpressPath.replace(/\/$/, '');

    // ---------------------------------------------------------------- Network
    // Two AZs, no NAT gateway (saves ~US$35/month): the web server sits in a public subnet
    // and only accepts traffic from CloudFront; the database is in isolated subnets.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'database', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    const cloudFrontPrefixListId =
      cfg.cloudFrontPrefixListId ??
      ec2.PrefixList.fromLookup(this, 'CloudFrontOriginFacing', {
        prefixListName: 'com.amazonaws.global.cloudfront.origin-facing',
      }).prefixListId;

    const webSg = new ec2.SecurityGroup(this, 'WebSg', {
      vpc,
      description: 'Web server: HTTP from CloudFront only. Admin access is via SSM, no SSH.',
      allowAllOutbound: true,
    });
    webSg.addIngressRule(ec2.Peer.prefixList(cloudFrontPrefixListId), ec2.Port.tcp(80), 'CloudFront origin-facing');

    const dbSg = new ec2.SecurityGroup(this, 'DbSg', {
      vpc,
      description: 'MySQL from the web server only',
      allowAllOutbound: false,
    });
    dbSg.addIngressRule(webSg, ec2.Port.tcp(3306), 'Web server');

    // ---------------------------------------------------------------- Secrets
    // Shared secret header: CloudFront adds it, Nginx rejects requests without it.
    const originSecret = new secretsmanager.Secret(this, 'OriginSecret', {
      description: 'MalaysianMotoring: header value CloudFront sends to the origin',
      generateSecretString: { excludePunctuation: true, passwordLength: 40 },
    });

    // ---------------------------------------------------------------- Database
    const db = new rds.DatabaseInstance(this, 'Database', {
      engine: rds.DatabaseInstanceEngine.mysql({ version: rds.MysqlEngineVersion.of('8.4', '8.4') }),
      instanceType: new ec2.InstanceType(cfg.dbInstanceType),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSg],
      credentials: rds.Credentials.fromGeneratedSecret('wpadmin', {
        secretName: `${cfg.stackName}/database`,
      }),
      databaseName: 'wordpress',
      allocatedStorage: cfg.dbAllocatedStorageGiB,
      maxAllocatedStorage: cfg.dbMaxAllocatedStorageGiB,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      multiAz: cfg.dbMultiAz,
      publiclyAccessible: false,
      autoMinorVersionUpgrade: true,
      backupRetention: Duration.days(cfg.dbBackupRetentionDays),
      // 02:00-03:00 daily and Sunday 03:30-04:30 Malaysia time (UTC+8)
      preferredBackupWindow: '18:00-19:00',
      preferredMaintenanceWindow: 'sat:19:30-sat:20:30',
      cloudwatchLogsExports: ['error'],
      deletionProtection: true,
      removalPolicy: RemovalPolicy.SNAPSHOT,
    });

    // ---------------------------------------------------------------- Media / migration bucket
    // migration/                 database dump and site tarball for the import script
    // web/wp-content/uploads/... offloaded media, served by CloudFront when uploadsOnS3 is on
    const bucket = new s3.Bucket(this, 'MediaBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [
        { id: 'old-versions', noncurrentVersionExpiration: Duration.days(30) },
        { id: 'migration-files', prefix: 'migration/', expiration: Duration.days(90) },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---------------------------------------------------------------- Web server
    const role = new iam.Role(this, 'WebRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('CloudWatchAgentServerPolicy'),
      ],
    });
    originSecret.grantRead(role);
    db.secret!.grantRead(role);
    bucket.grantReadWrite(role);

    const instanceType = new ec2.InstanceType(cfg.instanceType);
    const arch = instanceType.architecture === ec2.InstanceArchitecture.ARM_64 ? 'arm64' : 'amd64';
    // Cached in cdk.context.json on first synth, so the server is never replaced by a new AMI
    // release. To move to a newer AMI on purpose: `npx cdk context --reset <key>` then deploy.
    const ami = ec2.MachineImage.fromSsmParameter(
      `/aws/service/canonical/ubuntu/server/${cfg.ubuntuRelease}/stable/current/${arch}/hvm/ebs-gp3/ami-id`,
      { os: ec2.OperatingSystemType.LINUX, cachedInContext: true },
    );

    const nginxSite = fill(fs.readFileSync(path.join(ASSETS, 'nginx-site.conf'), 'utf8'), {
      WP_PATH: wp,
      PHP_VERSION: cfg.phpVersion,
      PAGE_CACHE_SECONDS: String(cfg.pageCacheSeconds),
    });
    const setupScript = fill(fs.readFileSync(path.join(ASSETS, 'setup-server.sh'), 'utf8'), {
      REGION: cfg.region,
      PHP_VERSION: cfg.phpVersion,
      WP_PATH: wp,
      ORIGIN_SECRET_ARN: originSecret.secretArn,
      PAGE_CACHE_SECONDS: String(cfg.pageCacheSeconds),
      NGINX_SITE_B64: Buffer.from(nginxSite).toString('base64'),
    });
    const userData = ec2.UserData.custom(setupScript);

    const instance = new ec2.Instance(this, 'WebServer', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType,
      machineImage: ami,
      securityGroup: webSg,
      role,
      userData,
      requireImdsv2: true,
      disableApiTermination: true,
      blockDevices: [
        {
          deviceName: '/dev/sda1',
          volume: ec2.BlockDeviceVolume.ebs(cfg.rootVolumeGiB, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
      ],
    });

    // Fixed public IP so CloudFront's origin name never changes across stop/start.
    const eip = new ec2.CfnEIP(this, 'WebIp', { domain: 'vpc' });
    const eipAssoc = new ec2.CfnEIPAssociation(this, 'WebIpAssociation', {
      allocationId: eip.attrAllocationId,
      instanceId: instance.instanceId,
    });
    const dashedIp = Fn.join('-', Fn.split('.', eip.attrPublicIp));
    const computeDomain =
      cfg.region === 'us-east-1' ? 'compute-1.amazonaws.com' : `${cfg.region}.compute.amazonaws.com`;
    const originDomain = Fn.join('', ['ec2-', dashedIp, '.', computeDomain]);

    // ---------------------------------------------------------------- CloudFront
    const webOrigin = new origins.HttpOrigin(originDomain, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
      customHeaders: { 'X-Origin-Verify': originSecret.secretValue.unsafeUnwrap() },
      readTimeout: Duration.seconds(60),
      keepaliveTimeout: Duration.seconds(30),
    });

    // Pages: anonymous visitors share one cached copy; logged-in users are split out by the
    // x-wp-auth header that the viewer-request function sets, and never cached (origin says no-store).
    const pageCachePolicy = new cloudfront.CachePolicy(this, 'PageCachePolicy', {
      comment: 'WordPress pages: query strings + x-wp-auth in key, no cookies',
      defaultTtl: Duration.seconds(cfg.pageCacheSeconds),
      minTtl: Duration.seconds(0),
      maxTtl: Duration.days(1),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      headerBehavior: cloudfront.CacheHeaderBehavior.allowList('x-wp-auth'),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.all(),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });
    const pageOriginRequestPolicy = new cloudfront.OriginRequestPolicy(this, 'PageOriginRequestPolicy', {
      comment: 'WordPress pages: forward Host, protocol and cookies',
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.all(),
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(
        'Host',
        'CloudFront-Forwarded-Proto',
        'CloudFront-Viewer-Country',
        'Referer',
        'User-Agent',
      ),
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
    });
    const staticCachePolicy = new cloudfront.CachePolicy(this, 'StaticCachePolicy', {
      comment: 'WordPress static files: query strings (?ver=) in key',
      defaultTtl: Duration.days(7),
      minTtl: Duration.seconds(0),
      maxTtl: Duration.days(365),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      headerBehavior: cloudfront.CacheHeaderBehavior.none(),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.all(),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });

    const viewerRequestFn = new cloudfront.Function(this, 'ViewerRequestFn', {
      comment: 'Apex and root redirects; split logged-in users from the page cache',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(
        fill(fs.readFileSync(path.join(ASSETS, 'viewer-request.js'), 'utf8'), {
          APEX_HOST: cfg.apexHost && cfg.domainNames.includes(cfg.apexHost) ? cfg.apexHost : '',
          PRIMARY_HOST: cfg.primaryHost,
          WP_PATH: wp,
        }),
      ),
    });

    const dynamicBehavior: cloudfront.BehaviorOptions = {
      origin: webOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_AND_CLOUDFRONT_2022,
      compress: true,
    };
    const staticBehavior: cloudfront.BehaviorOptions = {
      origin: webOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      // Some old plugins post to PHP files under wp-content; POSTs are never cached.
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: staticCachePolicy,
      compress: true,
    };

    const additionalBehaviors: Record<string, cloudfront.BehaviorOptions> = {
      [`${wp}/wp-admin/*`]: dynamicBehavior,
      [`${wp}/wp-login.php`]: dynamicBehavior,
      [`${wp}/wp-json/*`]: dynamicBehavior,
      [`${wp}/wp-cron.php`]: dynamicBehavior,
      [`${wp}/wp-comments-post.php`]: dynamicBehavior,
      [`${wp}/xmlrpc.php`]: dynamicBehavior,
    };
    if (cfg.uploadsOnS3) {
      additionalBehaviors[`${wp}/wp-content/uploads/*`] = {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
      };
    }
    additionalBehaviors[`${wp}/wp-content/*`] = staticBehavior;
    additionalBehaviors[`${wp}/wp-includes/*`] = staticBehavior;

    const priceClass = {
      '100': cloudfront.PriceClass.PRICE_CLASS_100,
      '200': cloudfront.PriceClass.PRICE_CLASS_200,
      ALL: cloudfront.PriceClass.PRICE_CLASS_ALL,
    }[cfg.priceClass];

    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      comment: 'MalaysianMotoring WordPress',
      domainNames: cfg.domainNames.length ? cfg.domainNames : undefined,
      certificate: cfg.certificateArn
        ? acm.Certificate.fromCertificateArn(this, 'Certificate', cfg.certificateArn)
        : undefined,
      minimumProtocolVersion: cfg.certificateArn ? cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021 : undefined,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass,
      defaultBehavior: {
        origin: webOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: pageCachePolicy,
        originRequestPolicy: pageOriginRequestPolicy,
        compress: true,
        functionAssociations: [
          { function: viewerRequestFn, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
      },
      additionalBehaviors,
    });
    distribution.node.addDependency(eipAssoc);

    // ---------------------------------------------------------------- Backups
    const backupPlan = new backup.BackupPlan(this, 'ServerBackupPlan', {
      backupPlanRules: [
        new backup.BackupPlanRule({
          ruleName: 'Daily',
          // 03:00 Malaysia time
          scheduleExpression: events.Schedule.cron({ minute: '0', hour: '19' }),
          deleteAfter: Duration.days(cfg.serverBackupRetentionDays),
        }),
      ],
    });
    backupPlan.addSelection('WebServer', {
      resources: [backup.BackupResource.fromConstruct(instance)],
    });

    // ---------------------------------------------------------------- Alarms
    const alarmTopic = new sns.Topic(this, 'Alarms', { displayName: 'MalaysianMotoring alarms' });
    if (cfg.alarmEmail) {
      alarmTopic.addSubscription(new subs.EmailSubscription(cfg.alarmEmail));
    }
    const notify = new cwActions.SnsAction(alarmTopic);
    const ec2Metric = (metricName: string, statistic = 'Maximum') =>
      new cloudwatch.Metric({
        namespace: 'AWS/EC2',
        metricName,
        dimensionsMap: { InstanceId: instance.instanceId },
        statistic,
        period: Duration.minutes(1),
      });

    const systemCheck = new cloudwatch.Alarm(this, 'WebSystemCheckFailed', {
      alarmDescription: 'AWS hardware problem under the web server; instance is recovered automatically',
      metric: ec2Metric('StatusCheckFailed_System'),
      threshold: 1,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    });
    systemCheck.addAlarmAction(new cwActions.Ec2Action(cwActions.Ec2InstanceAction.RECOVER), notify);

    const instanceCheck = new cloudwatch.Alarm(this, 'WebInstanceCheckFailed', {
      alarmDescription: 'Web server OS not responding; instance is rebooted automatically',
      metric: ec2Metric('StatusCheckFailed_Instance'),
      threshold: 1,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    });
    instanceCheck.addAlarmAction(new cwActions.Ec2Action(cwActions.Ec2InstanceAction.REBOOT), notify);

    new cloudwatch.Alarm(this, 'WebCpuHigh', {
      alarmDescription: 'Web server CPU above 80% for 15 minutes',
      metric: ec2Metric('CPUUtilization', 'Average').with({ period: Duration.minutes(5) }),
      threshold: 80,
      evaluationPeriods: 3,
    }).addAlarmAction(notify);

    new cloudwatch.Alarm(this, 'WebCpuCreditsLow', {
      alarmDescription: 'Burstable CPU credits nearly used up; consider a larger instance',
      metric: ec2Metric('CPUCreditBalance', 'Minimum').with({ period: Duration.minutes(5) }),
      threshold: 20,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
    }).addAlarmAction(notify);

    new cloudwatch.Alarm(this, 'DbStorageLow', {
      alarmDescription: 'Database free storage below 2 GiB',
      metric: db.metricFreeStorageSpace({ period: Duration.minutes(5) }),
      threshold: 2 * 1024 ** 3,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
    }).addAlarmAction(notify);

    new cloudwatch.Alarm(this, 'DbCpuHigh', {
      alarmDescription: 'Database CPU above 80% for 15 minutes',
      metric: db.metricCPUUtilization({ period: Duration.minutes(5) }),
      threshold: 80,
      evaluationPeriods: 3,
    }).addAlarmAction(notify);

    // ---------------------------------------------------------------- Outputs
    new CfnOutput(this, 'CloudFrontDomain', { value: distribution.distributionDomainName });
    new CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new CfnOutput(this, 'WebServerInstanceId', { value: instance.instanceId });
    new CfnOutput(this, 'WebServerConnect', {
      value: `aws ssm start-session --region ${cfg.region} --target ${instance.instanceId}`,
    });
    new CfnOutput(this, 'OriginDomain', { value: originDomain });
    new CfnOutput(this, 'DatabaseEndpoint', { value: db.dbInstanceEndpointAddress });
    new CfnOutput(this, 'DatabaseSecretArn', { value: db.secret!.secretArn });
    new CfnOutput(this, 'MediaBucketName', { value: bucket.bucketName });
    new CfnOutput(this, 'AlarmTopicArn', { value: alarmTopic.topicArn });
  }
}
