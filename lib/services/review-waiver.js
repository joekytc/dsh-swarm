/** Cancel only the tasks closed by the committed waiver, after its atomic service batch. */
export async function waiveReviewAndCancel(service, reviewTaskId, targetTaskId, reason, actor, agents) {
    const event = await service.waiveReview(reviewTaskId, targetTaskId, reason, actor);
    const ids = [event.payload['reworkTaskId'], event.payload['followupReviewTaskId']]
        .filter((id) => typeof id === 'string');
    const results = await Promise.all(ids.map(async (taskId) => {
        const sessionId = 'kbn-' + taskId;
        try {
            await agents?.get(sessionId)?.cancel('waived-rework-closed');
            return null;
        }
        catch {
            return { taskId, sessionId, code: 'cancel-failed' };
        }
    }));
    const cancellationFailures = results.filter(result => result !== null);
    return {
        ...event,
        committed: true,
        cancellationFailures,
        ...(cancellationFailures.length ? {
            warning: 'Review waiver committed. Failed sessions may still be running; manually stop the sessions listed in cancellationFailures.',
        } : {}),
    };
}
