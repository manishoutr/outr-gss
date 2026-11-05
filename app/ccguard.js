/* item 94: command-centre request guard, shared by admin.js and the test gate.
   Only the LATEST request may land a board or touch loading state, so an
   out-of-order response (including an A->B->A tournament switch) can never
   render a stale board or clear a newer request's loading flag. When a specific
   tournament was requested, the response's resolved edition must match it
   exactly; a null request means the platform default, accepted as resolved. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CCGuard = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function begin(S, edition) {
    S.ccReq = (S.ccReq || 0) + 1;
    S.ccReqEd = edition || null;
    S.ccLoading = true;
    return S.ccReq;
  }
  function isCurrent(S, reqId) { return reqId === S.ccReq; }
  function settleSuccess(S, reqId, response, validCC) {
    if (!isCurrent(S, reqId)) return false;
    S.ccLoading = false;
    var respEd = (response && response.edition && typeof response.edition.id === 'string') ? response.edition.id : null;
    if (S.ccReqEd && respEd !== S.ccReqEd) { S.cc = null; return true; }
    S.cc = validCC(response) ? response : null;
    return true;
  }
  function settleFailure(S, reqId) {
    if (!isCurrent(S, reqId)) return false;
    S.ccLoading = false;
    S.cc = null;
    return true;
  }
  return { begin: begin, isCurrent: isCurrent, settleSuccess: settleSuccess, settleFailure: settleFailure };
});
