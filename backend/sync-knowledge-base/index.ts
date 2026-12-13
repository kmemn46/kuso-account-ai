import { BedrockAgentClient, StartIngestionJobCommand } from '@aws-sdk/client-bedrock-agent';
import { S3Event } from 'aws-lambda';

const client = new BedrockAgentClient({});

export const handler = async (event: S3Event): Promise<void> => {

    const knowledgeBaseId = process.env.KNOWLEDGE_BASE_ID!;
    const dataSourceId = process.env.DATA_SOURCE_ID!;

    console.log('S3 Event received:', JSON.stringify(event, null, 2));

    try {
        const command = new StartIngestionJobCommand({
            knowledgeBaseId,
            dataSourceId,
            description: `Triggered automatically by S3 event (${event.Records[0]?.eventName})`,
        });

        const response = await client.send(command);
        console.log('Ingestion job started:', response.ingestionJob?.ingestionJobId);
    } catch (error: any) {
        // すでに別の同期ジョブが実行中の場合（ConflictException）は正常系として扱う
        if (error.name === 'ConflictException') {
            console.log('Ingestion job is already in progress. Skipping duplicate trigger.');
            return;
        }
        throw error;
    }
}
