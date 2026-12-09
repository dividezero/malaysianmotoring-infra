import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import { Construct } from 'constructs';

export interface CertificateStackProps extends StackProps {
  readonly domainNames: string[];
}

/**
 * Optional: an ACM certificate in us-east-1 (CloudFront only accepts certificates from there).
 * Validation is by DNS. During deploy, CloudFormation shows the CNAME records to add at your
 * DNS host; the deploy finishes once they resolve. Put the output ARN into config.certificateArn.
 */
export class CertificateStack extends Stack {
  constructor(scope: Construct, id: string, props: CertificateStackProps) {
    super(scope, id, props);

    const [first, ...rest] = props.domainNames;
    const cert = new acm.Certificate(this, 'Certificate', {
      domainName: first,
      subjectAlternativeNames: rest.length ? rest : undefined,
      validation: acm.CertificateValidation.fromDns(),
    });

    new CfnOutput(this, 'CertificateArn', { value: cert.certificateArn });
  }
}
