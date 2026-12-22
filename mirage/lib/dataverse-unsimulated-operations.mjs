// Standard Dataverse operations a client can call through the Web API and Mirage has no handler for. Such a call is a gap
// in the simulator, so the Web API says so (501) instead of answering the not-found it keeps for every other name.
// Most messages of the platform catalogue are no Web API operation and keep the not-found: internal ones (Send, Route),
// those the Web API offers as HTTP requests (Create, Assign) and those only the SDK has (RetrieveMembersTeam).

const names = (text) => text.trim().split(/\s+/);

/**
 * The Web API action and function reference of Dataverse, and the operations the message tables of the Dynamics 365
 * table reference (learn.microsoft.com/dynamics365/developer/reference/entities) name as a Web API action or function,
 * both read 2026-12-22, without those Mirage has a contract for. Operations a Microsoft solution installs (msdyn_, pm_)
 * come from the exported solution.
 */
const UNSIMULATED_OPERATIONS = new Set(
  names(`
  AddItemCampaign AddItemCampaignActivity AddListMembersList AddMemberList AddMembersBatchList ApplyRoutingRule
  CalculateActualValueOpportunity CalculateTotalTimeIncident CancelContract CancelSalesOrder CloneContract
  CloneProduct CloseIncident CloseQuote ConvertQuoteToSalesOrder ConvertSalesOrderToInvoice CopyCampaign
  CopyCampaignResponse CopyDynamicListToStatic CopyMembersList CreateActivitiesList DistributeCampaignActivity
  FindParentResourceGroup FulfillSalesOrder GenerateInvoiceFromOpportunity GenerateQuoteFromOpportunity
  GenerateSalesOrderFromOpportunity GetQuantityDecimal GetQuoteProductsFromOpportunity
  GetSalesOrderProductsFromOpportunity LockInvoicePricing LockSalesOrderPricing LoseOpportunity
  PublishProductHierarchy QualifyLead QualifyMemberList QuerySalesforceUnstructuredData
  QueryZendeskUnstructuredArticles RemoveItemCampaign RemoveItemCampaignActivity RemoveListMembersList
  RemoveMemberList RenewContract RenewEntitlement RetrieveByGroupResource RetrieveByResourceResourceGroup
  RetrieveByResourcesService RetrieveMembersBulkOperation RetrieveParentGroupsResourceGroup RetrieveProductProperties
  RetrieveSubGroupsResourceGroup RevertProduct ReviseQuote UpdateProductProperties WinOpportunity WinQuote
`),
);

/** Messages Mirage runs over SOAP that are neither a Web API operation nor one of its HTTP requests. */
const SOAP_ONLY_MESSAGES = new Set(['ExecuteFetch']);

/** What to tell a caller of `name` when no handler answers it, or null for a name that finds nothing. */
export function unsimulatedOperation(name) {
  if (SOAP_ONLY_MESSAGES.has(name))
    return `Mirage runs '${name}' over SOAP (the Organization service), not on the Web API.`;
  return UNSIMULATED_OPERATIONS.has(name) ? `The standard operation '${name}' is not simulated by Mirage.` : null;
}
