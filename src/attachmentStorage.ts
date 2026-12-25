import type { LocalFile } from './data';

export function attachmentSize(blob: LocalFile['blob']) {
    return blob instanceof Blob ? blob.size : blob.byteLength;
}

function rejectsBlob(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    if (error.name === 'BulkError' && 'failures' in error && Array.isArray(error.failures))
        return error.failures.length > 0 && error.failures.every(rejectsBlob);
    return error.name === 'DataCloneError' ||
        error.name === 'UnknownError' && /preparing Blob\/File data/i.test(error.message);
}

// Some private browser sessions accept bytes in IndexedDB but reject files.
// Retry only the local transaction. Keep the same attachment IDs.
export async function storeAttachments<T>(files: LocalFile[], save: (rows: LocalFile[]) => Promise<T>) {
    try { return await save(files); }
    catch (error) {
        if (!files.length || !rejectsBlob(error)) throw error;
        const rows: LocalFile[] = [];
        for (const file of files)
            rows.push(file.blob instanceof Blob ? { ...file, blob: await file.blob.arrayBuffer() } : file);
        return save(rows);
    }
}
