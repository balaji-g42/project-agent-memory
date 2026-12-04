export default `
(class_definition name: (identifier) @name) @definition.class
(class_definition name: (identifier) @base.class superclasses: (argument_list (identifier) @base.name))
(function_definition name: (identifier) @name) @definition.function
(call function: (identifier) @name) @call
(call function: (attribute object: (_) @receiver attribute: (identifier) @name)) @call.member
(import_statement name: (dotted_name) @source)
(import_statement name: (aliased_import name: (dotted_name) @source))
(import_from_statement module_name: (_) @source)
(parameters [(identifier) @param (typed_parameter (identifier) @param) (default_parameter name: (identifier) @param) (typed_default_parameter name: (identifier) @param)])
(import_from_statement module_name: (_) @ext.from name: [(dotted_name) @ext.name (aliased_import alias: (identifier) @ext.name)])
(import_statement name: (dotted_name) @source @ns.name)
(import_statement name: (aliased_import name: (dotted_name) @source alias: (identifier) @ns.name))
(import_from_statement module_name: (_) @ns.from name: (dotted_name) @ns.name)
(import_from_statement module_name: (_) @ns.from name: (aliased_import name: (dotted_name) @_n alias: (identifier) @ns.name))
(function_definition name: (identifier) @ret.name return_type: (type (identifier) @ret.type))
(assignment left: (identifier) @dcall.name right: (call function: (identifier) @dcall.fn))
(typed_parameter (identifier) @decl.name type: (type (identifier) @decl.type))
(typed_default_parameter name: (identifier) @decl.name type: (type (identifier) @decl.type))
(assignment left: (identifier) @decl.name type: (type (identifier) @decl.type))
((assignment left: (identifier) @decl.name right: (call function: (identifier) @decl.type)) (#match? @decl.type "^[A-Z]"))
((assignment left: (attribute object: (identifier) @_o) @decl.name right: (call function: (identifier) @decl.type)) (#not-eq? @_o "self") (#match? @decl.type "^[A-Z]"))
((assignment left: (attribute object: (identifier) @_self attribute: (identifier) @field.name) type: (type (identifier) @field.type)) (#eq? @_self "self"))
((assignment left: (attribute object: (identifier) @_self attribute: (identifier) @field.name) right: (call function: (identifier) @field.type)) (#eq? @_self "self") (#match? @field.type "^[A-Z]"))
((assignment left: (attribute object: (identifier) @_self attribute: (identifier) @field.name) right: (identifier) @field.from) (#eq? @_self "self"))
`;
