"""Fail closed on a sustained traffic or compute alarm. No permission to reopen."""
import boto3
import os


def handler(event, context):
    if (event.get("source") != "aws.cloudwatch"
            or event.get("alarmArn") != os.environ["ALARM_ARN"]
            or event.get("alarmData", {}).get("state", {}).get("value") != "ALARM"):
        raise ValueError("Expected the live usage alarm")
    client = boto3.client("lambda")
    try:
        client.remove_permission(
            FunctionName="ledgerlens-live", Qualifier="live", StatementId="EdgeUrl"
        )
    except client.exceptions.ResourceNotFoundException:
        pass  # A repeated delivery has the same effect.
    return "Live URL permission removed"
