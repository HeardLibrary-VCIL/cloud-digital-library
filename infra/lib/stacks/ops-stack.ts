import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import type * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';
import { PROJECT, resourceName, stageTags, type StageConfig } from '../stages.js';

export interface OpsStackProps extends StackProps {
  readonly stage: StageConfig;
  readonly alarmTopic: sns.ITopic;
}

/**
 * Per-stage operations stack (build plan §6.2, §6.12). S0 adds the tag-scoped cost budget;
 * S12 adds the dashboard, alarms and anomaly monitor.
 */
export class OpsStack extends Stack {
  readonly budgetName: string;

  constructor(scope: Construct, id: string, props: OpsStackProps) {
    super(scope, id, props);
    const { stage, alarmTopic } = props;
    const { monthlyLimitUsd, actualThresholdsPercent, forecastThresholdPercent } = stage.budget;

    this.budgetName = resourceName(stage, 'monthly-cost');

    const subscribers: budgets.CfnBudget.SubscriberProperty[] = [
      { subscriptionType: 'SNS', address: alarmTopic.topicArn },
      ...(stage.alarmEmail !== undefined
        ? [{ subscriptionType: 'EMAIL', address: stage.alarmEmail }]
        : []),
    ];
    const notification = (
      notificationType: 'ACTUAL' | 'FORECASTED',
      threshold: number,
    ): budgets.CfnBudget.NotificationWithSubscribersProperty => ({
      notification: {
        notificationType,
        comparisonOperator: 'GREATER_THAN',
        threshold,
        thresholdType: 'PERCENTAGE',
      },
      subscribers,
    });

    // Scoped to this stage's resources by cost allocation tags (Project AND Stage), so other
    // teams' spend in the shared account never counts. The tags only show up in billing data
    // once the payer account activates them as cost allocation tags (see ADR 0009).
    new budgets.CfnBudget(this, 'MonthlyCostBudget', {
      budget: {
        budgetName: this.budgetName,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: monthlyLimitUsd, unit: 'USD' },
        filterExpression: {
          and: [
            { tags: { key: 'Project', values: [PROJECT], matchOptions: ['EQUALS'] } },
            { tags: { key: 'Stage', values: [stage.name], matchOptions: ['EQUALS'] } },
          ],
        },
      },
      notificationsWithSubscribers: [
        ...actualThresholdsPercent.map((threshold) => notification('ACTUAL', threshold)),
        notification('FORECASTED', forecastThresholdPercent),
      ],
      // CfnBudget takes `ResourceTags` rather than `Tags`, so `Tags.of()` does not reach it.
      resourceTags: Object.entries(stageTags(stage)).map(([key, value]) => ({ key, value })),
    });

    new CfnOutput(this, 'BudgetName', { value: this.budgetName });
  }
}
