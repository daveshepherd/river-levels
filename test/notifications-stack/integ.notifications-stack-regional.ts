import 'source-map-support/register';
import { ExpectedResult, IntegTest, Match } from '@aws-cdk/integ-tests-alpha';
import { App, Aspects, Duration, Stack, Tags } from 'aws-cdk-lib';
import { AttributeType, TableV2 } from 'aws-cdk-lib/aws-dynamodb';
import { IFunction } from 'aws-cdk-lib/aws-lambda';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { SqsSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import { Queue } from 'aws-cdk-lib/aws-sqs';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
import { ApplyDestroyPolicyAspect } from '../../src/destroy-policy';
import { NotificationsStack } from '../../src/notifications-stack';

const app = new App();
Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

// Stand-ins for a regional API stack's station-status topic and the data
// stack's notifier-state and push-subscriptions tables, in the test's own
// region. Plain tables rather than the multi-region ones: the conditional
// claim works the same on them, creating and deleting the three-region tables
// took most of this test's 20 minutes, and integ.data-stack covers them.
const fixtures = new Stack(app, 'IntegrationTestRegionalNotificationsFixtures', {
  env: { region: 'eu-west-1' },
});
const statusTopic = new Topic(fixtures, 'station-status', { enforceSSL: true });
const stateTable = new TableV2(fixtures, 'notifier-state', {
  partitionKey: { name: 'station', type: AttributeType.STRING },
  pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
});
// Empty, so the web push deliverer sends nothing and needs no VAPID keys
const pushSubscriptionsTable = new TableV2(fixtures, 'push-subscriptions', {
  partitionKey: { name: 'id', type: AttributeType.STRING },
  pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
});
Aspects.of(fixtures).add(new ApplyDestroyPolicyAspect());

// A regional notifier, in log mode, so nothing is posted to X
const stackUnderTest = new NotificationsStack(app, 'IntegrationTestRegionalNotificationsStack', {
  env: { region: 'eu-west-1' },
  mode: 'log',
  pushSubscriptionsTableName: pushSubscriptionsTable.tableName,
  setDestroyPolicyToAllResources: true,
  stateTableName: stateTable.tableName,
  stations: [{ id: 'kenilworth', measureId: '2627-level-stage-i-15_min-mASD' }],
  statusTopic,
});
// Receives the announcements, so the test can check what was announced
const announcementsDLQ = new Queue(stackUnderTest, 'test-dlq', { enforceSSL: true });
const announcementsQueue = new Queue(stackUnderTest, 'test-queue', {
  deadLetterQueue: { queue: announcementsDLQ, maxReceiveCount: 5 },
  enforceSSL: true,
});
stackUnderTest.announcementsTopic.addSubscription(
  new SqsSubscription(announcementsQueue, { rawMessageDelivery: true }),
);
for (const stack of [fixtures, stackUnderTest]) {
  Tags.of(stack).add('endor:ManagedBy', 'cdk');
  Tags.of(stack).add('endor:Stage', 'development');
}

const integ = new IntegTest(app, 'RegionalNotificationsTest', {
  testCases: [stackUnderTest],
  assertionStack: new Stack(app, 'RegionalNotificationsTestAssertions', {
    env: { region: 'eu-west-1' },
  }),
  cdkCommandOptions: { destroy: { args: { force: true } } },
});

function publishStatus(state: string) {
  return integ.assertions.awsApiCall('@aws-sdk/client-sns', 'PublishCommand', {
    Message: JSON.stringify({
      station: 'kenilworth',
      depth: state === 'clear' ? 0.8 : 1.3,
      direction: 'rising',
      rate: 'moderate',
      state,
      lastUpdate: new Date().toISOString(),
    }),
    TopicArn: statusTopic.topicArn,
  });
}

function expectRecordedState(state: string, postedAt: unknown) {
  return integ.assertions
    .awsApiCall('@aws-sdk/client-dynamodb', 'GetItemCommand', {
      ConsistentRead: true,
      Key: { station: { S: 'kenilworth' } },
      TableName: stackUnderTest.stateTable.tableName,
    })
    .expect(
      ExpectedResult.objectLike({
        Item: { state: { S: state }, postedAt: { N: postedAt } },
      }),
    )
    .waitForAssertions({
      totalTimeout: Duration.minutes(5),
      interval: Duration.seconds(15),
      backoffRate: 2,
    });
}

// The first status is recorded without announcing, then a change is claimed,
// both through the conditional writes on the multi-region table, and
// announced once
publishStatus('clear')
  .next(expectRecordedState('clear', '0'))
  .next(publishStatus('flooded'))
  .next(expectRecordedState('flooded', Match.stringLikeRegexp('^[1-9][0-9]+$')))
  .next(
    integ.assertions
      .awsApiCall('SQS', 'ReceiveMessage', {
        MaxNumberOfMessages: 10,
        QueueUrl: announcementsQueue.queueUrl,
        WaitTimeSeconds: 20,
      })
      .expect(
        ExpectedResult.objectLike({
          Messages: [
            Match.objectLike({
              Body: Match.serializedJson(
                Match.objectLike({
                  station: 'kenilworth',
                  transition: 'risingFlooded',
                  state: 'flooded',
                  previousState: 'clear',
                }),
              ),
            }),
          ],
        }),
      )
      .waitForAssertions({
        totalTimeout: Duration.minutes(5),
        interval: Duration.seconds(15),
        backoffRate: 2,
      }),
  )
  // The web push deliverer handles an announcement: it scans the empty
  // push-subscriptions table and has no one to send to. Invoked directly,
  // as a single FilterLogEvents call for its log line can return an empty
  // page and a nextToken, which made a log check flaky. The topic's queue
  // subscriptions are covered by the stack's unit tests.
  .next(
    integ.assertions
      .invokeFunction({
        functionName: (
          stackUnderTest.node.findChild('web-push-deliverer-lambda') as IFunction
        ).functionName,
        payload: JSON.stringify({
          Records: [
            {
              messageId: 'integ-test-announcement',
              body: JSON.stringify({
                id: 'kenilworth:flooded:1700000000000',
                station: 'kenilworth',
                transition: 'risingFlooded',
                state: 'flooded',
                previousState: 'clear',
                depth: 1.3,
                lastUpdate: '2023-11-14T22:13:20.000Z',
                announcedAt: '2023-11-14T22:13:20.000Z',
              }),
            },
          ],
        }),
      })
      .expect(
        ExpectedResult.objectLike({
          Payload: Match.serializedJson({ batchItemFailures: [] }),
        }),
      ),
  );

NagSuppressions.addStackSuppressions(stackUnderTest, [
  {
    appliesTo: [
      'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
    ],
    id: 'AwsSolutions-IAM4',
    reason: 'it is acceptable to use build in iam policies for basic lambda runtime',
  },
  {
    appliesTo: ['Resource::*'],
    id: 'AwsSolutions-IAM5',
    reason: 'the lambda tracing option creates a wildcard policy',
  },
]);
for (const queue of [
  'ford-announcer-dead-letter-queue',
  'x-notifier-dead-letter-queue',
  'web-push-deliverer-dead-letter-queue',
  'test-dlq',
]) {
  NagSuppressions.addResourceSuppressionsByPath(
    stackUnderTest,
    `/IntegrationTestRegionalNotificationsStack/${queue}/Resource`,
    [
      {
        id: 'AwsSolutions-SQS3',
        reason: 'this queue is itself a dead-letter queue, so it does not need one of its own',
      },
    ],
  );
}
