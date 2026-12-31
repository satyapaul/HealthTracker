import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DemoStack } from '../lib/stacks/demo-stack';

// No env => credential-free placeholder VPC path (no AWS lookups).
const app = new cdk.App();
const stack = new DemoStack(app, 'PostOpCare-Demo', {
  config: {
    env: 'dev',
    account: '',
    region: 'ap-south-1',
    domainName: 'example.test',
    alertEmail: 'ops@example.test',
  },
});
const template = Template.fromStack(stack);

describe('PostOpCare-Demo stack', () => {
  test('security group allows only 80 and 443 ingress (no SSH)', () => {
    const groups = template.findResources('AWS::EC2::SecurityGroup');
    const ingress = Object.values(groups).flatMap(
      (g) =>
        (g.Properties.SecurityGroupIngress ?? []) as Array<{ FromPort: number; ToPort: number }>
    );
    expect(ingress.map((r) => r.FromPort).sort()).toEqual([443, 80].sort());
    expect(ingress.every((r) => r.FromPort === r.ToPort)).toBe(true);
    expect(ingress.some((r) => r.FromPort === 22)).toBe(false);
  });

  test('instance requires IMDSv2', () => {
    const launch = template.findResources('AWS::EC2::LaunchTemplate');
    const tokens = Object.values(launch).map(
      (l) => l.Properties.LaunchTemplateData.MetadataOptions?.HttpTokens
    );
    expect(tokens).toEqual(['required']);
  });

  test('root volume is encrypted 20GB gp3', () => {
    template.hasResourceProperties('AWS::EC2::Instance', {
      BlockDeviceMappings: [
        {
          DeviceName: '/dev/xvda',
          Ebs: Match.objectLike({ Encrypted: true, VolumeSize: 20, VolumeType: 'gp3' }),
        },
      ],
    });
  });

  test('instance is ARM t4g.small', () => {
    template.hasResourceProperties('AWS::EC2::Instance', { InstanceType: 't4g.small' });
  });

  test('has an Elastic IP and association', () => {
    template.resourceCountIs('AWS::EC2::EIP', 1);
    template.resourceCountIs('AWS::EC2::EIPAssociation', 1);
  });

  test('has the ECR repository postopcare-demo', () => {
    template.hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'postopcare-demo',
    });
  });

  test('instance role can only read/write SSM parameters under /postopcare/demo/', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['ssm:GetParameter', 'ssm:PutParameter'],
          }),
        ]),
      },
    });
    expect(JSON.stringify(template.toJSON())).toContain('parameter/postopcare/demo/*');
  });

  test('stack tags identify the demo', () => {
    const tags = stack.tags.tagValues();
    expect(tags).toMatchObject({
      Project: 'PostOpCare',
      Purpose: 'stakeholder-demo',
      Environment: 'demo',
    });
  });
});
