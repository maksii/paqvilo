// @test-kind compatibility: generated table classes in a plug-in (https://learn.microsoft.com/power-apps/developer/data-platform/write-plug-in, https://learn.microsoft.com/power-apps/developer/data-platform/org-service/use-organizationservicecontext); no recorded run names the classes a hosted service answers
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrSolution } from './support/clr-solution.mjs';

const CLASSES = `
  [System.Runtime.Serialization.DataContract] [EntityLogicalName("contact")]
  public class Contact : Entity {
    public Contact() : base("contact") {}
    [AttributeLogicalName("contactid")] public Guid? ContactId { get { return GetAttributeValue<Guid?>("contactid"); } set { SetAttributeValue("contactid", value); base.Id = value ?? Guid.Empty; } }
    [AttributeLogicalName("contactid")] public override Guid Id { get { return base.Id; } set { ContactId = value; } }
    [AttributeLogicalName("lastname")] public string LastName { get { return GetAttributeValue<string>("lastname"); } set { SetAttributeValue("lastname", value); } }
    [AttributeLogicalName("parentcustomerid")] public EntityReference ParentCustomerId { get { return GetAttributeValue<EntityReference>("parentcustomerid"); } set { SetAttributeValue("parentcustomerid", value); } }
  }
  [System.Runtime.Serialization.DataContract] [EntityLogicalName("account")]
  public class Account : Entity {
    public Account() : base("account") {}
    [AttributeLogicalName("accountid")] public Guid? AccountId { get { return GetAttributeValue<Guid?>("accountid"); } set { SetAttributeValue("accountid", value); base.Id = value ?? Guid.Empty; } }
    [AttributeLogicalName("accountid")] public override Guid Id { get { return base.Id; } set { AccountId = value; } }
    [AttributeLogicalName("name")] public string Name { get { return GetAttributeValue<string>("name"); } set { SetAttributeValue("name", value); } }
    [RelationshipSchemaName("contact_customer_accounts")] public System.Collections.Generic.IEnumerable<Contact> contact_customer_accounts { get { return GetRelatedEntities<Contact>("contact_customer_accounts", null); } set { SetRelatedEntities<Contact>("contact_customer_accounts", null, value); } }
  }
  // A class that cannot be built counts as none.
  [EntityLogicalName("task")] public abstract class TaskBase : Entity { protected TaskBase() : base("task") {} }`;
// The account's description names the case; its answer is the message of the failed create, which also undoes its rows.
const program = (
  cases,
  attributes = '',
) => `using System; using System.Linq; using Microsoft.Xrm.Sdk; using Microsoft.Xrm.Sdk.Client; using Microsoft.Xrm.Sdk.Messages; using Microsoft.Xrm.Sdk.Query;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")] ${attributes}
namespace Contoso.Plugins {${CLASSES}
  public class Do : IPlugin { public void Execute(IServiceProvider services) {
    var ctx = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
    var factory = (IOrganizationServiceFactory)services.GetService(typeof(IOrganizationServiceFactory));
    var svc = factory.CreateOrganizationService(ctx.UserId);
    var target = (Entity)ctx.InputParameters["Target"]; var account = target.Id; var answer = "no case";
    using (var oc = new OrganizationServiceContext(svc)) switch (target.GetAttributeValue<string>("description")) {${cases}
    }
    throw new InvalidPluginExecutionException(answer);
  } } }`;
async function host(t, source) {
  const { call } = await clrSolution(t, {
    source: '',
    files: { 'Plugins.cs': source },
    types: ['Do'],
    steps: [{ n: 50, type: 'Do', message: 'Create', entity: 'account', stage: 40 }],
  });
  return async (description) => {
    const response = await call('POST', 'accounts', { name: 'Contoso', description });
    assert.equal(response.status, 400);
    return (await response.json()).error.message;
  };
}
const byContact = 'new QueryExpression("contact") { ColumnSet = new ColumnSet("lastname") }';

test('a plug-in assembly with generated classes reads its rows as those classes', { skip: CLR_SKIP }, async (t) => {
  const run = await host(
    t,
    program(
      `
      case "query": { svc.Create(new Contact { LastName = "early" }); var found = oc.CreateQuery<Contact>().Where(c => c.LastName == "early").ToList(); answer = found.Count + " " + found[0].GetType().Name + " " + found[0].LastName + " " + (found[0].Id == found[0].ContactId) + " " + found[0].EntityState; break; }
      case "join": { svc.Create(new Contact { LastName = "kid", ParentCustomerId = new EntityReference("account", account) }); var rows = (from c in oc.CreateQuery<Contact>() join a in oc.CreateQuery<Account>() on c.ParentCustomerId.Id equals a.AccountId where a.Name == "Contoso" select new { c.LastName, a.Name }).ToList(); answer = rows.Count + " " + rows[0].LastName + " " + rows[0].Name; break; }
      case "page": { for (var i = 0; i < 5; i++) svc.Create(new Contact { LastName = "p" + i }); answer = string.Join(",", oc.CreateQuery<Contact>().OrderByDescending(c => c.LastName).Skip(1).Take(2).ToList().Select(c => c.LastName)); break; }
      case "load": { svc.Create(new Contact { LastName = "kid", ParentCustomerId = new EntityReference("account", account) }); var row = oc.CreateQuery<Account>().First(a => a.AccountId == account); oc.LoadProperty(row, "contact_customer_accounts"); answer = row.contact_customer_accounts.Single().LastName; break; }
      case "change": { var id = svc.Create(new Contact { LastName = "a" }); var gone = svc.Create(new Contact { LastName = "gone" }); var row = oc.CreateQuery<Contact>().First(c => c.ContactId == id); row.LastName = "b"; oc.UpdateObject(row); oc.DeleteObject(oc.CreateQuery<Contact>().First(c => c.ContactId == gone)); oc.SaveChanges(); answer = string.Join(",", svc.RetrieveMultiple(${byContact}).Entities.Cast<Contact>().Select(c => c.LastName)); break; }
      case "service": {
        var id = svc.Create(new Contact { LastName = "a", ParentCustomerId = new EntityReference("account", account) }); var columns = new ColumnSet("lastname");
        var related = new RelationshipQueryCollection(); related.Add(new Relationship("contact_customer_accounts"), ${byContact});
        var tree = ((RetrieveResponse)svc.Execute(new RetrieveRequest { Target = new EntityReference("account", account), ColumnSet = new ColumnSet("name"), RelatedEntitiesQuery = related })).Entity;
        var many = new ExecuteMultipleRequest { Settings = new ExecuteMultipleSettings { ReturnResponses = true }, Requests = new OrganizationRequestCollection { new RetrieveRequest { Target = new EntityReference("contact", id), ColumnSet = columns }, new RetrieveMultipleRequest { Query = ${byContact} } } };
        var items = ((ExecuteMultipleResponse)svc.Execute(many)).Responses;
        var all = new ExecuteTransactionRequest { ReturnResponses = true, Requests = new OrganizationRequestCollection { new RetrieveRequest { Target = new EntityReference("contact", id), ColumnSet = columns } } };
        var generic = new OrganizationRequest("Retrieve"); generic["Target"] = new EntityReference("contact", id); generic["ColumnSet"] = columns;
        answer = string.Join(" ", new[] { svc.Retrieve("contact", id, columns), svc.RetrieveMultiple(new FetchExpression("<fetch><entity name='contact'><attribute name='lastname' /></entity></fetch>")).Entities[0], tree, tree.RelatedEntities[new Relationship("contact_customer_accounts")].Entities[0], ((RetrieveResponse)items[0].Response).Entity, ((RetrieveMultipleResponse)items[1].Response).EntityCollection.Entities[0], ((RetrieveResponse)((ExecuteTransactionResponse)svc.Execute(all)).Responses[0]).Entity, (Entity)svc.Execute(generic)["Entity"] }.Select(e => e.GetType().Name)); break; }
      case "plain": {
        var none = ${byContact}; none.Criteria.AddCondition("lastname", ConditionOperator.Equal, "nobody"); var empty = svc.RetrieveMultiple(none);
        var task = svc.Create(new Entity("task") { Attributes = { { "subject", "s" } } }); var other = svc.Retrieve("task", task, new ColumnSet("subject"));
        answer = empty.Entities.Count + " " + empty.EntityName + " " + other.GetType().Name + " " + target.GetType().Name + " " + ctx.PostEntityImages.Values.Concat(ctx.InputParameters.Values.OfType<Entity>()).All(e => e.GetType() == typeof(Entity)); break; }`,
      '[assembly: ProxyTypesAssembly]',
    ),
  );
  assert.equal(await run('query'), '1 Contact early True Unchanged');
  assert.equal(await run('join'), '1 kid Contoso');
  assert.equal(await run('page'), 'p3,p2');
  assert.equal(await run('load'), 'kid');
  assert.equal(await run('change'), 'b');
  assert.equal(await run('service'), 'Contact Contact Account Contact Contact Contact Contact Contact');
  assert.equal(
    await run('plain'),
    '0 contact Entity Entity True',
    'the context and a table without a class stay Entity',
  );
});

test('without the attribute rows stay Entity until the factory names an assembly', { skip: CLR_SKIP }, async (t) => {
  const run = await host(
    t,
    program(`
      case "factory": {
        var id = svc.Create(new Contact { LastName = "a" }); Func<string> read = () => factory.CreateOrganizationService(ctx.UserId).Retrieve("contact", id, new ColumnSet("lastname")).GetType().Name;
        var proxies = (IProxyTypesAssemblyProvider)factory; var before = read(); proxies.ProxyTypesAssembly = typeof(Contact).Assembly; var named = read(); proxies.ProxyTypesAssembly = null; answer = before + " " + named + " " + read(); break; }`),
  );
  assert.equal(await run('factory'), 'Entity Contact Entity');
});

test('SaveChanges creates rows without an explicit id', { skip: CLR_SKIP }, async (t) => {
  const run = await host(
    t,
    program(`
      case "add": { var a = new Entity("contact"); a["lastname"] = "one"; var b = new Entity("contact"); b["lastname"] = "two"; var given = new Entity("contact", new Guid("c0c00000-0000-4000-8000-0000000000aa")); given["lastname"] = "given"; oc.AddObject(a); oc.AddObject(b); oc.AddObject(given); oc.SaveChanges(); answer = (a.Id != Guid.Empty && b.Id != Guid.Empty && a.Id != b.Id) + " " + given.Id + " " + svc.RetrieveMultiple(${byContact}).Entities.Count; break; }
      case "related": {
        var parent = new Entity("account", account); oc.Attach(parent); var kid = new Entity("contact"); kid["lastname"] = "kid"; oc.AddRelatedObject(parent, new Relationship("contact_customer_accounts"), kid);
        var linked = new Entity("contact"); linked["lastname"] = "linked"; oc.AddObject(linked); oc.AddLink(parent, new Relationship("contact_customer_accounts"), linked); oc.SaveChanges();
        var query = ${byContact}; query.Criteria.AddCondition("parentcustomerid", ConditionOperator.Equal, account); answer = string.Join(",", svc.RetrieveMultiple(query).Entities.Select(e => (string)e["lastname"]).OrderBy(n => n)); break; }`),
  );
  assert.equal(await run('add'), 'True c0c00000-0000-4000-8000-0000000000aa 3');
  assert.equal(await run('related'), 'kid,linked');
});
