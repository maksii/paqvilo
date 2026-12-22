// @test-kind security: text that a trace, the request audit or a diagnostic keeps never holds a credential of its XML, JSON or URLs
// The credentials auditText masks in structured text (lib/secret-text.mjs), in every form that a value inside a value takes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { auditQuery, auditText } from '../lib/audit-log.mjs';

const xml = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// .NET writes the characters of markup and quotes in a JSON string as \u003C, \u003E and \u0022.
const dotnet = (text) =>
  JSON.stringify(text).replaceAll('<', '\\u003C').replaceAll('>', '\\u003E').replaceAll('\\"', '\\u0022');
const NESTED = {
  'JSON string': (text) => JSON.stringify({ body: text }),
  'JSON in a JSON string': (text) => JSON.stringify({ body: JSON.stringify({ body: text }) }),
  '.NET JSON string': dotnet,
  'XML text': (text) => `<r>${xml(text)}</r>`,
  'XML in XML text': (text) => `<r>${xml(xml(text))}</r>`,
};
const masked = (cases) => cases.map(([input]) => [input, auditText(input)]);
// The inputs whose credential stays readable when the text is itself a value of another text.
const readableNested = (cases) =>
  cases.flatMap(([input]) =>
    Object.entries(NESTED)
      .filter(([, nest]) => auditText(nest(input)).includes('S3CRET'))
      .map(([form]) => `${form}: ${input}`),
  );

test('the content of an element with a secret name is masked and its tags stay', () => {
  const cases = [
    ['<password>S3CRET</password> after', '<password>[redacted]</password> after'],
    [
      '<o:Password Type="t" i:type="c:string">S3CRET</o:Password><n>keep</n>',
      '<o:Password Type="t" i:type="c:string">[redacted]</o:Password><n>keep</n>',
    ],
    ['<password><![CDATA[S3CRET</password>S3CRET<b]]></password><n/>', '<password>[redacted]</password><n/>'],
    ['<password>S3CRET&lt;S3CRET</password><n/>', '<password>[redacted]</password><n/>'],
    ['<password><password>S3CRET</password>S3CRET</password><n/>', '<password>[redacted]</password><n/>'],
    // A body that the payload limit cut.
    ['<a><ClientSecret>S3CRET', '<a><ClientSecret>[redacted]'],
    ['<password value="S3CRET"/><n/>', '<password value="[redacted]"/><n/>'],
  ];
  assert.deepEqual(masked(cases), cases);
  assert.deepEqual(readableNested(cases), []);
});

test('the value after a key that names a credential is masked, as an element and as an attribute', () => {
  const cases = [
    [
      '<b:key>authvalue</b:key><b:value i:type="c:string">S3CRET</b:value><b:key>name</b:key><b:value>keep</b:value>',
      '<b:key>authvalue</b:key><b:value i:type="c:string">[redacted]</b:value><b:key>name</b:key><b:value>keep</b:value>',
    ],
    ['<key>authvalue</key>\r\n  <value>S3CRET', '<key>authvalue</key>\r\n  <value>[redacted]'],
    ['<Name>ClientSecret</Name><Value>S3CRET</Value>', '<Name>ClientSecret</Name><Value>[redacted]</Value>'],
    ['<add key="ClientSecret" value="S3CRET"/>', '<add key="ClientSecret" value="[redacted]"/>'],
    ["<add value='S3CRET' key='ClientSecret'/><n/>", "<add value='[redacted]' key='ClientSecret'/><n/>"],
    ['<add value="S3CRET>S3CRET" key="ClientSecret" k="1"/>', '<add value="[redacted]" key="ClientSecret" k="1"/>'],
    ['<add key="ClientSecret" value="S3CRET', '<add key="ClientSecret" value="[redacted]'],
    [
      '<settings><setting name="x-functions-key" value="S3CRET" /></settings>',
      '<settings><setting name="x-functions-key" value="[redacted]" /></settings>',
    ],
    ['<input name="password" value="S3CRET<S3CRET">keep', '<input name="password" value="[redacted]">keep'],
    ['<input name=password value=S3CRET>keep', '<input name=password value=[redacted]>keep'],
    [
      '<setting name="Password" serializeAs="String">\r\n  <value>S3CRET</value></setting><value>keep</value>',
      '<setting name="Password" serializeAs="String">\r\n  <value>[redacted]</value></setting><value>keep</value>',
    ],
  ];
  assert.deepEqual(masked(cases), cases);
  assert.deepEqual(readableNested(cases), []);
});

test('a quoted credential is masked up to its own closing quote, however deep its quotes are escaped', () => {
  const cases = [
    ['{"password":"S3CRET","user":"keep"}', '{"password":[redacted],"user":"keep"}'],
    ['{"authvalue":"S3CRET S3CRET"}', '{"authvalue":[redacted]}'],
    ['authvalue=S3CRET&a=1', 'authvalue=[redacted]&a=1'],
    ['{"privateKey":"S3CRET\\nS3CRET","a":1}', '{"privateKey":[redacted],"a":1}'],
    ['password="C:\\" token="S3CRET" keep', 'password=[redacted] token=[redacted] keep'],
    ["password eq 'S3CRET''S3CRET' and a eq 1", 'password eq [redacted] and a eq 1'],
    ['Password="S3CRET""S3CRET";Server=keep', 'Password=[redacted];Server=keep'],
    [
      '{"secretValue":"S3CRET","sas":"S3CRET","sig":"S3CRET"}',
      '{"secretValue":[redacted],"sas":[redacted],"sig":[redacted]}',
    ],
    [
      '[{"key":"authvalue","value":"S3CRET"},{"key":"name","value":"keep"}]',
      '[{"key":"authvalue","value":[redacted]},{"key":"name","value":"keep"}]',
    ],
    ['{\n  "Name": "x-functions-key",\n  "Value": "S3CRET', '{\n  "Name": "x-functions-key",\n  "Value": [redacted]'],
  ];
  assert.deepEqual(masked(cases), cases);
  assert.deepEqual(readableNested(cases), []);
  assert.equal(auditText('{"password":"S3\\"CRET","user":"keep"}'), '{"password":[redacted],"user":"keep"}');
});

test('the user name and password of a URL are masked and its host stays', () => {
  const cases = [
    ['http://user:S3CRET@127.0.0.1:9/hook', 'http://[redacted]@127.0.0.1:9/hook'],
    ['https://S3CRET@host.test/x', 'https://[redacted]@host.test/x'],
    ['amqps://a:S3CRET@S3CRET@host.test:5671/', 'amqps://[redacted]@host.test:5671/'],
    ['http:\\/\\/u:S3CRET@host.test', 'http:\\/\\/[redacted]@host.test'],
    ['https://token:S3CRET@host.test/', 'https://[redacted]@host.test/'],
    ["http://u:it'S3CRET@host.test/a", 'http://[redacted]@host.test/a'],
    ['http://u:a S3CRET@host.test/a b@c.test', 'http://[redacted]@host.test/a b@c.test'],
    [
      '?to=https%3A%2F%2Fu%3AS3CRET%2540S3CRET%40host.test%2Fa&b=c%40d',
      '?to=https%3A%2F%2F[redacted]%40host.test%2Fa&b=c%40d',
    ],
  ];
  assert.deepEqual(masked(cases), cases);
  assert.deepEqual(readableNested(cases), []);
});

test('a credential in a URL that is a query value of another URL is masked, encoded once or twice', () => {
  const inner = '/members?access_token=S3CRET';
  const code = '/callback?page=1&code=S3CRET';
  for (const target of [inner, code])
    for (const encoded of [encodeURIComponent(target), encodeURIComponent(encodeURIComponent(target))]) {
      assert.doesNotMatch(auditText(`/SignIn?returnUrl=${encoded}`), /S3CRET/, encoded);
      assert.doesNotMatch(JSON.stringify(auditQuery(new URLSearchParams({ returnUrl: encoded }))), /S3CRET/, encoded);
    }
  assert.equal(auditText('/SignIn?returnUrl=%2Fmembers%3Fpage%3D2'), '/SignIn?returnUrl=%2Fmembers%3Fpage%3D2');
});

test('names, flags, labels, placeholders and addresses that hold no credential stay readable', () => {
  for (const text of [
    '<b:key>isauthvalueset</b:key><b:value>true</b:value>',
    '{"isauthvalueset":true}',
    '{"key":"tokentype","value":"Bearer"}',
    '{"key":"password","value":null}',
    'a SAS design; x-sas-mode=1 sigma=2 design: x',
    '<add key="secretName" value="vault-entry"/>',
    '<add key="SharedAccessKeyName" value="RootManage"/>',
    '<TokenType>Bearer</TokenType>',
    '<b:key>name</b:key><b:value>Password</b:value>',
    '<data name="Password_Label"><value>Your password</value></data>',
    '<data name="Password" xml:space="preserve"><value>Password</value></data>',
    '<a:PagingCookie>&lt;cookie page="1"&gt;&lt;x_name last="b" first="a" /&gt;&lt;/cookie&gt;</a:PagingCookie>',
    'Pass --token <token> to sign in, or --secret <client-secret>.',
    'if (count < token && total > 1) next();',
    'https://host.test/a@b?q=c@d mailto:a@b.test a@b.test http://@parameters(1)/x',
    'http://127.0.0.1:8080 answers a@b.test',
    '{"url":"http://host.test:80","mail":"a@b.test"}',
    '?to=https%3A%2F%2Fhost.test%2Fa%40b',
  ])
    assert.equal(auditText(text), text);
});
