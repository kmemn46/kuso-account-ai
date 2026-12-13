import * as cdk from 'aws-cdk-lib';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import * as s3vectors from 'aws-cdk-lib/aws-s3vectors';
import { Construct } from 'constructs';
import * as path from 'path';

export interface BedrockKnowledgeBaseRagProps {
    /** 環境 */
    envName: string;
    removalPolicy: cdk.RemovalPolicy;
}

export class BedrockKnowledgeBaseRagConstruct extends Construct {

    public readonly knowledgeBaseId: string;
    public readonly knowledgeBaseArn: string;
    public readonly documentBucket: s3.Bucket;

    constructor(scope: Construct, id: string, props: BedrockKnowledgeBaseRagProps) {
        super(scope, id);

        const { envName, removalPolicy } = props;
        const stack = cdk.Stack.of(this);
        const rootLockFile = path.join(__dirname, '../../../package-lock.json');

        // =================================================================
        // 1. ドキュメント格納用 S3 バケット（PDF / Markdown / テキスト等）
        // =================================================================
        this.documentBucket = new s3.Bucket(this, 'RagDocumentBucket', {
            bucketName: `${envName}-genai-rag-docs`,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            encryption: s3.BucketEncryption.S3_MANAGED,
            enforceSSL: true,
            removalPolicy: removalPolicy,
            autoDeleteObjects: removalPolicy === cdk.RemovalPolicy.DESTROY,
        });

        // =================================================================
        // 2. Amazon S3 Vectors（ベクトルバケット ＆ ベクトルインデックス）
        // =================================================================
        const vectorBucket = new s3vectors.CfnVectorBucket(this, 'RagVectorBucket', {
            vectorBucketName: `${envName}-genai-rag-vectors`
        });

        const vectorIndex = new s3vectors.CfnIndex(this, 'RagVectorIndex', {
            vectorBucketArn: vectorBucket.attrVectorBucketArn,
            indexName: `${envName}-genai-rag-index`,
            dataType: 'float32',
            dimension: 1024, // Amazon Titan Text Embeddings V2 のデフォルト次元数は 1024
            distanceMetric: 'cosine',
            // ★ 超重要：Bedrockが自動付与する長文テキスト等をフィルタ対象外にし、2KBメタデータ制限エラーを防ぐ
            metadataConfiguration: {
                nonFilterableMetadataKeys: [
                    'AMAZON_BEDROCK_TEXT',
                    'AMAZON_BEDROCK_METADATA',
                ],
            },
        });

        // vectorBucketArn:を渡しているため、依存関係は省略可能
        // vectorIndex.node.addDependency(vectorBucket);

        // =================================================================
        // 3. Bedrock Knowledge Base 用 IAM ロール
        // =================================================================
        const kbRole = new iam.Role(this, 'BedrockKbRole', {
            assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com', {
                conditions: {
                    StringEquals: { 'aws:SourceAccount': stack.account },
                    ArnLike: {
                        'aws:SourceArn': `arn:aws:bedrock:${stack.region}:${stack.account}:knowledge-base/*`,
                    },
                },
            }),
        });

        // ドキュメントS3バケットの読み取り権限
        this.documentBucket.grantRead(kbRole);

        // 埋め込みモデル（Titan Text Embeddings V2）の実行権限
        const embeddingModelArn = `arn:aws:bedrock:${stack.region}::foundation-model/amazon.titan-embed-text-v2:0`;
        kbRole.addToPolicy(
            new iam.PolicyStatement({
                effect: iam.Effect.ALLOW,
                actions: ['bedrock:InvokeModel'],
                resources: [embeddingModelArn],
            })
        );

        // S3 Vectors へのベクトル書き込み・検索・削除権限
        kbRole.addToPolicy(
            new iam.PolicyStatement({
                effect: iam.Effect.ALLOW,
                actions: [
                    's3vectors:GetIndex',
                    's3vectors:PutVectors',
                    's3vectors:GetVectors',
                    's3vectors:DeleteVectors',
                    's3vectors:QueryVectors'
                ],
                // 全インデックスを許可
                // 特定のindexの場合は、resources: [vectorIndex.attrIndexArn],
                resources: [
                    vectorBucket.attrVectorBucketArn,
                    `${vectorBucket.attrVectorBucketArn}/*`,
                ],
            })
        );

        // =================================================================
        // 4. Amazon Bedrock Knowledge Base ＆ Data Source 作成
        // =================================================================
        const knowledgeBase = new bedrock.CfnKnowledgeBase(this, 'KnowledgeBase', {
            name: `${envName}-genai-rag-kb`,
            description: 'Low-cost RAG Knowledge Base backed by Amazon S3 Vectors',
            roleArn: kbRole.roleArn,
            knowledgeBaseConfiguration: {
                type: 'VECTOR',
                vectorKnowledgeBaseConfiguration: {
                    embeddingModelArn,
                },
            },
            storageConfiguration: {
                type: 'S3_VECTORS',
                s3VectorsConfiguration: {
                    vectorBucketArn: vectorBucket.attrVectorBucketArn,
                    indexArn: vectorIndex.attrIndexArn,
                },
            },
        });

        // IAMポリシーとベクトルインデックスが完全に作成されてからKBを作る
        knowledgeBase.node.addDependency(kbRole);
        knowledgeBase.node.addDependency(vectorIndex);

        const dataSource = new bedrock.CfnDataSource(this, 'KbDataSource', {
            name: `${envName}-genai-rag-s3-datasource`,
            knowledgeBaseId: knowledgeBase.attrKnowledgeBaseId,
            dataSourceConfiguration: {
                type: 'S3',
                s3Configuration: {
                    bucketArn: this.documentBucket.bucketArn,
                },
            },
            // チャンク分割設定（日本語ドキュメントでも扱いやすい標準設定）
            vectorIngestionConfiguration: {
                chunkingConfiguration: {
                    chunkingStrategy: 'FIXED_SIZE',
                    fixedSizeChunkingConfiguration: {
                        maxTokens: 500,
                        overlapPercentage: 20,
                    },
                },
            },
        });

        // =================================================================
        // 5. S3アップロード時に自動で同期（Ingestion）を走らせるイベント駆動Lambda
        // =================================================================
        const functionSync = `${envName}-kb-sync-api`;

        // ロググループを明示的に作成する
        const logGroupSync = new logs.LogGroup(this, 'KbSyncLogGroup', {
            logGroupName: `/aws/lambda/${functionSync}`,
            removalPolicy: removalPolicy,
            retention: logs.RetentionDays.ONE_WEEK,
        });

        const syncLambda = new NodejsFunction(this, 'KbSyncLambda', {
            functionName: functionSync,
            runtime: lambda.Runtime.NODEJS_24_X,
            entry: path.join(__dirname, '../../../backend/sync-knowledge-base/index.ts'),
            depsLockFilePath: rootLockFile,
            handler: 'handler',
            timeout: cdk.Duration.seconds(30),
            logGroup: logGroupSync,
            environment: {
                KNOWLEDGE_BASE_ID: knowledgeBase.attrKnowledgeBaseId,
                DATA_SOURCE_ID: dataSource.attrDataSourceId,
            },
            bundling: {
                externalModules: ['@aws-sdk/*'],
            },
        });

        // 同期ジョブ起動権限のみを付与
        syncLambda.addToRolePolicy(
            new iam.PolicyStatement({
                effect: iam.Effect.ALLOW,
                actions: ['bedrock:StartIngestionJob'],
                resources: [knowledgeBase.attrKnowledgeBaseArn],
            })
        );

        // S3バケットへの作成・削除イベントをトリガーに設定
        this.documentBucket.addEventNotification(
            s3.EventType.OBJECT_CREATED,
            new s3n.LambdaDestination(syncLambda)
        );

        this.documentBucket.addEventNotification(
            s3.EventType.OBJECT_REMOVED,
            new s3n.LambdaDestination(syncLambda)
        );

        this.knowledgeBaseId = knowledgeBase.attrKnowledgeBaseId;
        this.knowledgeBaseArn = knowledgeBase.attrKnowledgeBaseArn;
    }

    // Lambdaから検索するためのヘルパーメソッド
    public grantRetrieve(grantee: iam.IGrantable): iam.Grant {
        return iam.Grant.addToPrincipal({
            grantee,
            actions: ['bedrock:Retrieve'],
            resourceArns: [this.knowledgeBaseArn],
        });
    }

}
