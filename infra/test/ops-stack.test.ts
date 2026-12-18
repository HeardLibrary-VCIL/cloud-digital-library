import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { synthStage } from './helpers.js';

const notification = (NotificationType: string, Threshold: number) =>
  Match.objectLike({
    Notification: {
      NotificationType,
      ComparisonOperator: 'GREATER_THAN',
      Threshold,
      ThresholdType: 'PERCENTAGE',
    },
    Subscribers: [{ SubscriptionType: 'SNS', Address: Match.anyValue() }],
  });

describe('Ops stack budget', () => {
  const { templates } = synthStage('dev-x');
  const ops = templates.ops;

  it('is a $100/month cost budget named for the stage', () => {
    ops.resourceCountIs('AWS::Budgets::Budget', 1);
    ops.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: {
        BudgetName: 'cdl-dev-x-monthly-cost',
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
        BudgetLimit: { Amount: 100, Unit: 'USD' },
      },
    });
  });

  it('is filtered to this stage by the Project AND Stage tags', () => {
    ops.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: {
        FilterExpression: {
          And: [
            { Tags: { Key: 'Project', Values: ['cdl'], MatchOptions: ['EQUALS'] } },
            { Tags: { Key: 'Stage', Values: ['dev-x'], MatchOptions: ['EQUALS'] } },
          ],
        },
      },
    });
    // The legacy CostFilters form cannot AND two tags; make sure nobody reintroduces it.
    const budget = Object.values(ops.findResources('AWS::Budgets::Budget'))[0] as {
      Properties: { Budget: Record<string, unknown> };
    };
    expect(budget.Properties.Budget).not.toHaveProperty('CostFilters');
  });

  it('alerts the alarm topic at 50/80/100% actual and 100% forecast', () => {
    ops.hasResourceProperties('AWS::Budgets::Budget', {
      NotificationsWithSubscribers: [
        notification('ACTUAL', 50),
        notification('ACTUAL', 80),
        notification('ACTUAL', 100),
        notification('FORECASTED', 100),
      ],
    });
    ops.hasResourceProperties('AWS::Budgets::Budget', {
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({
          Subscribers: [
            {
              SubscriptionType: 'SNS',
              Address: {
                'Fn::GetStackOutput': Match.objectLike({ StackName: 'Cdl-dev-x-Foundation' }),
              },
            },
          ],
        }),
      ]),
    });
  });

  it('also emails the alarm address when one is configured', () => {
    const withEmail = synthStage('dev-x', { alarmEmail: 'ops@example.edu' }).templates.ops;
    withEmail.hasResourceProperties('AWS::Budgets::Budget', {
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({
          Subscribers: [
            Match.objectLike({ SubscriptionType: 'SNS' }),
            { SubscriptionType: 'EMAIL', Address: 'ops@example.edu' },
          ],
        }),
      ]),
    });
  });

  it('scopes each stage’s budget to its own Stage tag', () => {
    synthStage('demo').templates.ops.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: {
        BudgetName: 'cdl-demo-monthly-cost',
        FilterExpression: {
          And: Match.arrayWith([
            { Tags: { Key: 'Stage', Values: ['demo'], MatchOptions: ['EQUALS'] } },
          ]),
        },
      },
    });
  });
});
