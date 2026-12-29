class PublicationError extends Error {}

async function publishPlan({ roadmap, plan, request, user, save, current }) {
  const endpoint = 'https://api.github.com/repos/' + roadmap.repository + '/issues';
  const { drafts } = plan;
  const signal = AbortSignal.timeout(45000);
  const permissions = 'Verify GitHub sign-in and the GitHub App’s Issues read and write permission.';
  const uncertain = 'A previous issue creation is unconfirmed. Check GitHub before retrying or abandoning this plan.';

  async function api(path, body) {
    if (!current() || signal.aborted) {
      const error = new PublicationError(signal.aborted ? 'Publication timed out.' : 'GitHub sign-in expired.');
      error.rejected = true; // No request was dispatched.
      throw error;
    }
    const response = await request(endpoint + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal,
      headers: {
        Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + user.token,
        'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2026-03-10',
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const error = new PublicationError([401, 403, 404].includes(response.status)
        ? permissions : 'GitHub rejected a roadmap change. Check issue and dependency limits.');
      error.rejected = [400, 401, 403, 404, 422].includes(response.status);
      throw error;
    }
    return response.json();
  }

  async function lookup(path, match) {
    // Never treat a truncated listing as evidence that a write failed.
    for (let page = 1; page <= 5; page++) {
      const items = await api(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
      if (!Array.isArray(items)) throw Error();
      const item = items.find(match);
      if (item || items.length < 100) return item;
    }
    throw new PublicationError('GitHub returned too many results to verify this change.');
  }

  function checkIssue(issue, number) {
    if (!Number.isSafeInteger(issue?.id) || !Number.isSafeInteger(number) || number < 1 ||
        issue.pull_request || issue.html_url?.toLowerCase() !== 'https://github.com/' +
        roadmap.repository + '/issues/' + number) throw Error();
    return issue;
  }

  async function create(draft, index) {
    const marker = '<!-- roadmap-plan:' + plan.id + ':' + index + ' -->';
    let issue;
    if (draft.creating) {
      issue = await lookup('?state=all&sort=created&direction=desc', (item) =>
        item.user?.id === user.userId && item.body?.endsWith(marker) && !item.pull_request);
      if (!issue) throw new PublicationError(uncertain);
    } else {
      draft.creating = true;
      await save();
      try {
        issue = await api('', { title: draft.title, body: draft.body + '\n\n' + marker });
      } catch (error) {
        if (error.rejected) {
          delete draft.creating;
          await save();
        }
        throw error;
      }
    }
    checkIssue(issue, issue.number);
    draft.number = issue.number;
    draft.id = issue.id;
    delete draft.creating;
    await save();
  }

  let step = 'Checking the parent issue';
  try {
    checkIssue(await api('/' + roadmap.number), roadmap.number);
    const children = '/' + roadmap.number + '/sub_issues';
    const targets = new Map();
    for (const [index, draft] of drafts.entries()) {
      step = 'Creating P' + (index + 1);
      if (!draft.number) await create(draft, index);
      step = 'Attaching #' + draft.number;
      const attached = () => lookup(children, (child) => child.id === draft.id);
      if (!await attached()) {
        await api(children, { sub_issue_id: draft.id });
        if (!await attached()) throw Error();
      }
      targets.set('P' + (index + 1), draft.id);
      const blockers = '/' + draft.number + '/dependencies/blocked_by';
      for (const ref of draft.blockedBy) {
        step = 'Linking ' + ref + ' to #' + draft.number;
        if (!targets.has(ref)) {
          const number = Number(ref.slice(1));
          const existing = await lookup(children, (child) => child.number === number &&
            child.html_url?.toLowerCase() === 'https://github.com/' + roadmap.repository + '/issues/' + number);
          targets.set(ref, checkIssue(existing, number).id);
        }
        const id = targets.get(ref);
        const linked = () => lookup(blockers, (item) => item.id === id);
        if (!await linked()) {
          await api(blockers, { issue_id: id });
          if (!await linked()) throw Error();
        }
      }
      draft.linked = true;
      await save();
    }
  } catch (error) {
    const reason = error instanceof PublicationError ? error.message :
      drafts.some((item) => item.creating) ? uncertain : 'Could not verify the GitHub response. Retry to reconcile changes.';
    return step + ' failed. ' + reason;
  }
}

module.exports = { publishPlan };
