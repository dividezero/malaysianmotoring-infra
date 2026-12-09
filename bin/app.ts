#!/usr/bin/env node
import { App, Tags } from 'aws-cdk-lib';
import { config } from '../lib/config';
import { CertificateStack } from '../lib/certificate-stack';
import { WordPressStack } from '../lib/wordpress-stack';

const app = new App();

if (config.createCertificateFor?.length) {
  new CertificateStack(app, `${config.stackName}-Certificate`, {
    env: { account: config.account, region: 'us-east-1' },
    domainNames: config.createCertificateFor,
    description: 'MalaysianMotoring: CloudFront certificate (us-east-1)',
  });
}

new WordPressStack(app, config.stackName, {
  env: { account: config.account, region: config.region },
  config,
  description: 'MalaysianMotoring: WordPress on EC2 + RDS MySQL behind CloudFront',
  terminationProtection: true,
});

Tags.of(app).add('Project', 'malaysianmotoring');
Tags.of(app).add('ManagedBy', 'cdk');
