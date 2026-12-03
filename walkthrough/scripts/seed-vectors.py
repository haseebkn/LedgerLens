"""Embed only the synthetic walkthrough warehouse into its own vector store."""
import json
import os
from pathlib import Path
import chromadb
from chromadb.config import Settings
import duckdb
from sentence_transformers import SentenceTransformer

root = Path(__file__).resolve().parents[2]
demo = root / os.environ.get('WALKTHROUGH_DEMO', '.demo/walkthrough')
with duckdb.connect(str(demo/'financial_engine.db'),read_only=True) as connection:
    rows = connection.execute('SELECT row_id,summary_text,source,CAST(event_timestamp AS VARCHAR) FROM main_analytics.fct_context_rows ORDER BY row_id').fetchall()
model = SentenceTransformer('all-MiniLM-L6-v2',device='cpu',local_files_only=True)
client = chromadb.PersistentClient(path=str(demo/'vector_store'),settings=Settings(anonymized_telemetry=False))
collection = client.get_or_create_collection('financial_communication_context',metadata={'hnsw:space':'cosine'})
vectors = model.encode([row[1] for row in rows],normalize_embeddings=True).tolist()
collection.upsert(ids=[row[0] for row in rows],documents=[row[1] for row in rows],embeddings=vectors,
    metadatas=[{'source_system':row[2],'record_date':row[3]} for row in rows])
print(json.dumps({'synthetic_records':len(rows),'vector_records':collection.count(),'model':'all-MiniLM-L6-v2','device':'CPU'}))
