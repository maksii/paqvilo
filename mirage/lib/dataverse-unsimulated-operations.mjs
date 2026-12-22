// Standard Dataverse operations Mirage has no handler for. Such a call is a gap in the simulator, so the Web API says so
// (501) instead of answering the not-found it keeps for a mistyped name. The names are those of the platform message
// catalogue and of the request classes of Microsoft.Xrm.Sdk and Microsoft.Crm.Sdk.Proxy that have no operation contract.
import { PLATFORM_OPERATIONS } from './dataverse-operation-contracts.mjs';
import {
  PLATFORM_MESSAGES_UNRECORDED,
  PLATFORM_SDK_MESSAGES,
  PRIVATE_PLATFORM_MESSAGES_UNRECORDED,
} from './dataverse-sdk-message-catalogue.mjs';

const names = (text) => text.trim().split(/\s+/);

// SDK request names the message catalogue does not list.
const SDK_REQUESTS = names(`
  AddItemCampaign AddItemCampaignActivity AddListMembersList AddMemberList AddProductToKit AddSubstituteProduct
  ApplyRoutingRule CalculateActualValueOpportunity CalculateTotalTimeIncident CancelContract CancelSalesOrder
  CloneContract CloneProduct CloseIncident CloseQuote CompoundCreate CompoundUpdate ConvertKitToProduct
  ConvertProductToKit ConvertQuoteToSalesOrder ConvertSalesOrderToInvoice CopyCampaign CopyCampaignResponse
  CopyDynamicListToStatic CopyMembersList CreateActivitiesList DistributeCampaignActivity ExecuteByIdSavedQuery
  ExecuteByIdUserQuery ExecuteFetch FindParentResourceGroup FulfillSalesOrder GenerateInvoiceFromOpportunity
  GenerateQuoteFromOpportunity GenerateSalesOrderFromOpportunity GetDecryptionKey GetDefaultPriceLevel
  GetInvoiceProductsFromOpportunity GetQuantityDecimal GetQuoteProductsFromOpportunity
  GetSalesOrderProductsFromOpportunity LockInvoicePricing LockSalesOrderPricing LoseOpportunity
  MakeAvailableToOrganizationReport MakeAvailableToOrganizationTemplate MakeUnavailableToOrganizationReport
  MakeUnavailableToOrganizationTemplate ProcessInboundEmail PropagateByExpression PublishProductHierarchy QualifyLead
  QualifyMemberList QueryMultipleSchedules RemoveItemCampaign RemoveItemCampaignActivity RemoveMemberList
  RemoveProductFromKit RemoveRelated RemoveSubstituteProduct RenewContract RenewEntitlement RetrieveByGroupResource
  RetrieveByResourceResourceGroup RetrieveByResourcesService RetrieveByTopIncidentProductKbArticle RetrieveFormXml
  RetrieveMembersBulkOperation RetrieveMembersTeam RetrieveParentGroupsResourceGroup RetrieveProductProperties
  RetrieveSubGroupsResourceGroup RetrieveSubsidiaryTeamsBusinessUnit RetrieveSubsidiaryUsersBusinessUnit
  RetrieveTeamsSystemUser RetrieveUserSettingsSystemUser RevertProduct ReviseQuote SetBusinessEquipment
  SetParentBusinessUnit SetRelated UnlockInvoicePricing UnlockSalesOrderPricing UpdateProductProperties
  UpdateUserSettingsSystemUser UtcTimeFromLocalTime WinOpportunity WinQuote
`);

// Messages the Web API offers as HTTP requests (rows, $ref, $batch, metadata sets), not as an action or function, so
// their name is no resource there either.
const HTTP_REQUESTS = new Set(
  names(`
  Assign Associate Create CreateAttribute CreateEntity CreateEntityKey CreateManyToMany CreateOneToMany CreateOptionSet
  Delete DeleteAttribute DeleteEntity DeleteEntityKey DeleteOptionSet DeleteRelationship Disassociate Execute
  ExecuteAsync ExecuteMultiple ExecuteTransaction Retrieve RetrieveAllOptionSets RetrieveAttribute RetrieveEntityKey
  RetrieveMultiple RetrieveOptionSet RetrieveRelationship SetState SetStateDynamicEntity Update UpdateAttribute
  UpdateEntity UpdateOptionSet UpdateRelationship Upsert
`),
);

const contracts = new Set(PLATFORM_OPERATIONS.map(([, attributes]) => attributes.Name));

export const UNSIMULATED_OPERATIONS = new Set(
  [
    ...Object.keys(PLATFORM_SDK_MESSAGES),
    ...PLATFORM_MESSAGES_UNRECORDED,
    ...PRIVATE_PLATFORM_MESSAGES_UNRECORDED,
    ...SDK_REQUESTS,
  ].filter((name) => !contracts.has(name) && !HTTP_REQUESTS.has(name)),
);
