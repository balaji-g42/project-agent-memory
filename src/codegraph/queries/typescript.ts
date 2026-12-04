import { base, jsx } from "./javascript.js";

const typescript = base + `
(abstract_class_declaration name: (type_identifier) @name) @definition.class
(interface_declaration name: (type_identifier) @name) @definition.interface
(enum_declaration name: (identifier) @name) @definition.enum
(abstract_method_signature name: (property_identifier) @name) @definition.method
(required_parameter pattern: (identifier) @decl.name type: (type_annotation (type_identifier) @decl.type))
(public_field_definition name: (property_identifier) @decl.name type: (type_annotation (type_identifier) @decl.type))
(variable_declarator name: (identifier) @decl.name type: (type_annotation (type_identifier) @decl.type))
(required_parameter pattern: (identifier) @decl.name type: (type_annotation (generic_type name: (type_identifier) @decl.type)))
(optional_parameter pattern: (identifier) @decl.name type: (type_annotation [(type_identifier) @decl.type (generic_type name: (type_identifier) @decl.type)]))
(public_field_definition name: (property_identifier) @decl.name type: (type_annotation (generic_type name: (type_identifier) @decl.type)))
(public_field_definition name: (property_identifier) @decl.name value: (new_expression constructor: (identifier) @decl.type))
(variable_declarator name: (identifier) @decl.name type: (type_annotation (generic_type name: (type_identifier) @decl.type)))
([(function_declaration name: (identifier) @ret.name return_type: (type_annotation [(type_identifier) @ret.type (generic_type name: (type_identifier) @ret.type)]))
  (method_definition name: (property_identifier) @ret.name return_type: (type_annotation [(type_identifier) @ret.type (generic_type name: (type_identifier) @ret.type)]))
  (abstract_method_signature name: (property_identifier) @ret.name return_type: (type_annotation [(type_identifier) @ret.type (generic_type name: (type_identifier) @ret.type)]))
  (variable_declarator name: (identifier) @ret.name value: (arrow_function return_type: (type_annotation [(type_identifier) @ret.type (generic_type name: (type_identifier) @ret.type)])))]
  (#not-eq? @ret.type "Promise"))
([(function_declaration name: (identifier) @ret.name return_type: (type_annotation (generic_type name: (type_identifier) @_p type_arguments: (type_arguments . [(type_identifier) @ret.type (generic_type name: (type_identifier) @ret.type)]))))
  (method_definition name: (property_identifier) @ret.name return_type: (type_annotation (generic_type name: (type_identifier) @_p type_arguments: (type_arguments . [(type_identifier) @ret.type (generic_type name: (type_identifier) @ret.type)]))))
  (abstract_method_signature name: (property_identifier) @ret.name return_type: (type_annotation (generic_type name: (type_identifier) @_p type_arguments: (type_arguments . [(type_identifier) @ret.type (generic_type name: (type_identifier) @ret.type)]))))
  (variable_declarator name: (identifier) @ret.name value: (arrow_function return_type: (type_annotation (generic_type name: (type_identifier) @_p type_arguments: (type_arguments . [(type_identifier) @ret.type (generic_type name: (type_identifier) @ret.type)])))))]
  (#eq? @_p "Promise"))
([(class_declaration name: (_) @base.class (class_heritage [(extends_clause value: (identifier) @base.name) (implements_clause (type_identifier) @base.name)]))
  (abstract_class_declaration name: (_) @base.class (class_heritage [(extends_clause value: (identifier) @base.name) (implements_clause (type_identifier) @base.name)]))])
(formal_parameters [(required_parameter pattern: (identifier) @param) (optional_parameter pattern: (identifier) @param)])
(required_parameter (accessibility_modifier) pattern: (identifier) @field.name type: (type_annotation [(type_identifier) @field.type (generic_type name: (type_identifier) @field.type)]))
`;

export const tsx = typescript + jsx;

export default typescript;
