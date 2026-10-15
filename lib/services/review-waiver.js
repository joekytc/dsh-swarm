/** Cancel only the tasks closed by the committed waiver, after its atomic service batch. */
export async function waiveReviewAndCancel(service, reviewTaskId, targetTaskId, reason, actor, agents) {
    const event = await service.waiveReview(reviewTaskId, targetTaskId, reason, actor);
    const ids = [event.payload['reworkTaskId'], event.payload['followupReviewTaskId']]
        .filter((id) => typeof id === 'string');
    await Promise.all(ids.map(id => agents?.get('kbn-' + id)?.cancel('waived-rework-closed')));
    return event;
}
