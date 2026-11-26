using System;
using System.Linq;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Web.Script.Serialization;
using Mono.Cecil;
using Mono.Cecil.Cil;

// Static metadata only. No target assembly is loaded into the CLR.
class UnityTextAsset
{
    static IEnumerable<TypeDefinition> Types(IEnumerable<TypeDefinition> roots)
    {
        foreach (var type in roots) { yield return type; foreach (var child in Types(type.NestedTypes)) yield return child; }
    }
    static object Operand(object value)
    {
        if (value is Instruction) return ((Instruction)value).Offset;
        if (value is Instruction[]) return ((Instruction[])value).Select(i => i.Offset).ToArray();
        if (value is VariableDefinition) return ((VariableDefinition)value).Index;
        if (value is ParameterDefinition) return ((ParameterDefinition)value).Index;
        if (value is MemberReference) return ((MemberReference)value).FullName;
        return value;
    }
    static bool UnityType(TypeReference type, string name, string assembly)
    {
        return type != null && type.FullName == name && type.Scope is AssemblyNameReference &&
            (type.Scope.Name == assembly || type.Scope.Name == "UnityEngine");
    }
    static string DeclaringAssembly(object operand)
    {
        var method = operand as MethodReference;
        if (method == null) return null;
        var scope = method.DeclaringType.Scope;
        var reference = scope as AssemblyNameReference;
        if (reference != null) return reference.Name;
        var module = scope as ModuleDefinition;
        return module != null && module.Assembly != null ? module.Assembly.Name.Name : null;
    }
    static IEnumerable<object> BundleLoads(MethodDefinition method)
    {
        if (method.IsStatic || method.HasParameters || method.ReturnType.FullName != "System.Void" ||
            (method.Name != "Awake" && method.Name != "Start") ||
            !UnityType(method.DeclaringType.BaseType, "UnityEngine.MonoBehaviour", "UnityEngine.CoreModule")) yield break;
        var code = method.Body.Instructions;
        var incoming = new HashSet<Instruction>();
        foreach (var op in code) {
            if (op.Operand is Instruction) incoming.Add((Instruction)op.Operand);
            if (op.Operand is Instruction[]) incoming.UnionWith((Instruction[])op.Operand);
        }
        for (int n = 0; n < code.Count; n++) {
            var load = code[n].Operand as MethodReference;
            if (code[n].OpCode != OpCodes.Call || load == null ||
                !UnityType(load.DeclaringType, "UnityEngine.AssetBundle", "UnityEngine.AssetBundleModule") ||
                (load.Name != "LoadFromFile" && load.Name != "LoadFromFileAsync")) continue;
            string literal = null, anchor = null;
            if (n >= 3 && !method.Body.HasExceptionHandlers && !incoming.Contains(code[n]) &&
                !incoming.Contains(code[n-1]) && !incoming.Contains(code[n-2]) &&
                load.Parameters.Count == 1 && load.Parameters[0].ParameterType.FullName == "System.String") {
                var getter = code[n-3].Operand as MethodReference;
                var combine = code[n-1].Operand as MethodReference;
                if (code[n-3].OpCode == OpCodes.Call && getter != null &&
                    UnityType(getter.DeclaringType, "UnityEngine.Application", "UnityEngine.CoreModule") &&
                    (getter.Name == "get_dataPath" || getter.Name == "get_streamingAssetsPath") &&
                    code[n-2].OpCode == OpCodes.Ldstr && code[n-1].OpCode == OpCodes.Call && combine != null &&
                    combine.FullName == "System.String System.IO.Path::Combine(System.String,System.String)" &&
                    new[] {"mscorlib", "System.Private.CoreLib", "System.Runtime.Extensions", "System.Runtime", "netstandard"}
                        .Contains(DeclaringAssembly(combine))) {
                    literal = (string)code[n-2].Operand;
                    anchor = getter.Name.Substring(4);
                }
            }
            yield return new { method = method.FullName, offset = code[n].Offset, relativePath = literal, anchor = anchor };
        }
    }
    static int Main(string[] args)
    {
        AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
        AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        try {
            Console.OutputEncoding = new System.Text.UTF8Encoding(false);
            if (args.Length != 1) throw new ArgumentException("Expected one source managed assembly");
            byte[] bytes = File.ReadAllBytes(args[0]);
            string digest; using (var sha = SHA256.Create()) digest = BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
            using (var module = ModuleDefinition.ReadModule(new MemoryStream(bytes))) {
                var methods = Types(module.Types).SelectMany(t => t.Methods).Where(m => m.HasBody).ToArray();
                // Candidate readers plus their callers and resource loaders. Avoid exporting unrelated story literals.
                var selected = new HashSet<string>(methods.Where(m => m.Body.Instructions.Any(i => i.Operand is MethodReference && ((MethodReference)i.Operand).DeclaringType.FullName == "System.String" && ((MethodReference)i.Operand).Name == "Split")).Select(m => m.FullName));
                foreach (var method in methods.Where(m => m.Body.Instructions.Any(i => i.Operand is MethodReference && selected.Contains(((MethodReference)i.Operand).FullName))).ToArray()) selected.Add(method.FullName);
                foreach (var method in methods.Where(m => m.Body.Instructions.Any(i => i.Operand is MethodReference && ((MethodReference)i.Operand).DeclaringType.FullName == "UnityEngine.Resources" && ((MethodReference)i.Operand).Name == "Load"))) selected.Add(method.FullName);
                foreach (var method in methods.Where(m => m.Body.Instructions.Any(i => {
                    var call = i.Operand as MethodReference;
                    return call != null && call.DeclaringType.FullName == "UnityEngine.Application" && call.Name == "get_streamingAssetsPath";
                }))) selected.Add(method.FullName);
                var builders = new HashSet<string>(methods.Where(m => selected.Contains(m.FullName)).SelectMany(m => m.Body.Instructions)
                    .Where(i => i.Operand is MethodReference && ((MethodReference)i.Operand).Name == "Append")
                    .Select(i => ((MethodReference)i.Operand).DeclaringType.FullName));
                var json = new JavaScriptSerializer { MaxJsonLength = 64000000, RecursionLimit = 128 };
                Console.WriteLine(json.Serialize(new { schema = "pinhao-unity-textasset-il-v1", assemblySha256 = digest,
                    streamingFileReaders = true, bundleLoads = methods.SelectMany(BundleLoads).ToArray(),
                    methods = methods.Where(m => selected.Contains(m.FullName)).Select(m => new { method = m.FullName, token = m.MetadataToken.ToInt32(),
                        hasExceptionHandlers = m.Body.HasExceptionHandlers,
                        instructions = m.Body.Instructions.Select(i => new { offset = i.Offset, op = i.OpCode.Name, operand = Operand(i.Operand),
                            declaringAssembly = DeclaringAssembly(i.Operand) }).ToArray() }).ToArray(),
                    builderMethods = methods.Where(m => builders.Contains(m.DeclaringType.FullName) && new[] { ".ctor", "Set", "Append", "ToString" }.Contains(m.Name))
                        .Select(m => new { type = m.DeclaringType.FullName, name = m.Name, signature = m.FullName,
                            hasExceptionHandlers = m.Body.HasExceptionHandlers,
                            instructions = m.Body.Instructions.Select(i => new { offset = i.Offset, op = i.OpCode.Name, operand = Operand(i.Operand),
                                declaringAssembly = DeclaringAssembly(i.Operand) }).ToArray() }).ToArray() }));
            }
            return 0;
        } catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }
}
