// A checkout installs parse5 for the toolkit and again for mirage/. The modules of lense/ import it from here, the copy
// that mirage/lib uses, so a process that loads both sides evaluates one parser (19 modules) instead of two. An installed
// package has one copy either way.
export * from 'parse5';
