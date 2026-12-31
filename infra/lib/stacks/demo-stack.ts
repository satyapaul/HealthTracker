import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { PostOpCareConfig } from '../types';

export interface DemoStackProps extends cdk.StackProps {
  config: PostOpCareConfig;
}

const DEMO_DIR = path.join(__dirname, '..', '..', 'demo');
const SSM_PATH = '/postopcare/demo';

function demoFile(name: string): string {
  return fs.readFileSync(path.join(DEMO_DIR, name), 'utf8');
}

/** Embed a file in user-data via a quoted heredoc (no shell expansion). */
function writeFileCommand(name: string, target: string, mode: string): string {
  const delim = `POC_EOF_${name.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;
  return `cat > ${target} <<'${delim}'\n${demoFile(name)}\n${delim}\nchmod ${mode} ${target}`;
}

/**
 * Stakeholder demo: one ARM EC2 instance running the real stack (Postgres +
 * Redis + API/SPA) under docker compose behind Caddy, reachable at
 * https://<eip>.sslip.io. NOT production: single instance, no backups, local
 * file storage. See docs/aws-demo.md.
 */
export class DemoStack extends cdk.Stack {
  public readonly repository: ecr.Repository;
  public readonly instance: ec2.Instance;

  constructor(scope: Construct, id: string, props: DemoStackProps) {
    super(scope, id, props);

    // Default VPC. Context lookup needs a resolved account; credential-free
    // runs (CI synth, jest) get a placeholder VPC so synth still works.
    const hasAccount = !cdk.Token.isUnresolved(this.account) && this.account !== '';
    const vpc = hasAccount
      ? ec2.Vpc.fromLookup(this, 'DefaultVpc', { isDefault: true })
      : ec2.Vpc.fromVpcAttributes(this, 'DefaultVpc', {
          vpcId: 'vpc-00000000',
          availabilityZones: ['ap-south-1a'],
          publicSubnetIds: ['subnet-00000000'],
        });

    this.repository = new ecr.Repository(this, 'Repo', {
      repositoryName: 'postopcare-demo',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
      lifecycleRules: [{ maxImageCount: 10 }],
    });

    const sg = new ec2.SecurityGroup(this, 'Sg', {
      vpc,
      description: 'PostOpCare demo: HTTP/HTTPS only (no SSH, use SSM Session Manager)',
      allowAllOutbound: true,
    });
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP (ACME + redirect)');
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');

    const role = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    this.repository.grantPull(role);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter', 'ssm:PutParameter'],
        resources: [
          this.formatArn({
            service: 'ssm',
            resource: 'parameter',
            resourceName: `${SSM_PATH.slice(1)}/*`,
          }),
        ],
      })
    );

    // Elastic IP first: its address feeds the sslip.io hostname used in user-data.
    const eip = new ec2.CfnEIP(this, 'Eip', { domain: 'vpc' });
    const demoHost = `${cdk.Fn.join('-', cdk.Fn.split('.', eip.ref))}.sslip.io`;

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      'mkdir -p /opt/postopcare',
      writeFileCommand('docker-compose.yml', '/opt/postopcare/docker-compose.yml', '644'),
      writeFileCommand('Caddyfile', '/opt/postopcare/Caddyfile', '644'),
      writeFileCommand('bootstrap.sh', '/opt/postopcare/bootstrap.sh', '755'),
      writeFileCommand('redeploy.sh', '/opt/postopcare/redeploy.sh', '755'),
      `DEMO_HOST=${demoHost} DEMO_REGION=${this.region} ECR_REPO_URI=${this.repository.repositoryUri} /opt/postopcare/bootstrap.sh`
    );

    this.instance = new ec2.Instance(this, 'Instance', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.SMALL),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        cpuType: ec2.AmazonLinuxCpuType.ARM_64,
      }),
      securityGroup: sg,
      role,
      requireImdsv2: true,
      associatePublicIpAddress: true,
      userData,
      userDataCausesReplacement: true,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(20, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            deleteOnTermination: true,
          }),
        },
      ],
    });
    cdk.Tags.of(this.instance).add('Name', 'PostOpCare-Demo');

    new ec2.CfnEIPAssociation(this, 'EipAssociation', {
      allocationId: eip.attrAllocationId,
      instanceId: this.instance.instanceId,
    });

    new cdk.CfnOutput(this, 'InstanceId', { value: this.instance.instanceId });
    new cdk.CfnOutput(this, 'ElasticIp', { value: eip.ref });
    new cdk.CfnOutput(this, 'DemoUrl', { value: `https://${demoHost}` });
    new cdk.CfnOutput(this, 'RepoUri', { value: this.repository.repositoryUri });
    new cdk.CfnOutput(this, 'RepoName', { value: this.repository.repositoryName });

    cdk.Tags.of(this).add('Project', 'PostOpCare');
    cdk.Tags.of(this).add('Purpose', 'stakeholder-demo');
    cdk.Tags.of(this).add('Environment', 'demo');
    cdk.Tags.of(this).add('ManagedBy', 'CDK');
  }
}
