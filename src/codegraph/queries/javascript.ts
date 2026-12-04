export const base = `
(function_declaration name: (identifier) @name) @definition.function
(generator_function_declaration name: (identifier) @name) @definition.function
(class_declaration name: (_) @name) @definition.class
((method_definition name: (_) @name) @definition.method (#not-eq? @name "constructor"))
(lexical_declaration (variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression)]) @definition.function)
(variable_declaration (variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression)]) @definition.function)
(program (lexical_declaration (variable_declarator name: (identifier) @name value: (call_expression)) @definition.function))
(program (export_statement (lexical_declaration (variable_declarator name: (identifier) @name value: (call_expression)) @definition.function)))
(call_expression function: (identifier) @name) @call
(call_expression function: (member_expression object: (_) @receiver property: (property_identifier) @name)) @call.member
(variable_declarator name: (identifier) @decl.name value: (new_expression constructor: (identifier) @decl.type))
(assignment_expression left: (identifier) @decl.name right: (new_expression constructor: (identifier) @decl.type))
(assignment_expression left: (member_expression object: (identifier)) @decl.name right: (new_expression constructor: (identifier) @decl.type))
(variable_declarator name: (identifier) @dcall.name value: [(call_expression function: (identifier) @dcall.fn) (await_expression (call_expression function: (identifier) @dcall.fn))])
(assignment_expression left: (member_expression object: (this) property: (property_identifier) @field.name) right: (new_expression constructor: (identifier) @field.type))
(assignment_expression left: (member_expression object: (this) property: (property_identifier) @field.name) right: (identifier) @field.from)
(new_expression constructor: (identifier) @name) @call
(import_statement source: (string (string_fragment) @source))
(import_statement (import_clause [(identifier) @ext.name (named_imports (import_specifier alias: (identifier) @ext.name))]) source: (string (string_fragment) @ext.from))
(import_statement (import_clause (named_imports (import_specifier name: (identifier) @ext.name !alias))) source: (string (string_fragment) @ext.from))
(import_statement (import_clause (namespace_import (identifier) @ns.name)) source: (string (string_fragment) @source))
(variable_declarator name: (identifier) @ns.name value: (await_expression (call_expression function: (import) arguments: (arguments . (string (string_fragment) @source)))))
(export_statement source: (string (string_fragment) @source))
((call_expression function: (identifier) @_fn arguments: (arguments . (string (string_fragment) @source))) (#eq? @_fn "require"))
`;

export const jsx = `
(jsx_opening_element name: (identifier) @name) @call
(jsx_self_closing_element name: (identifier) @name) @call
`;

export default base + jsx + `
(formal_parameters [(identifier) @param (assignment_pattern left: (identifier) @param)])
(class_declaration name: (_) @base.class (class_heritage (identifier) @base.name))
`;
